"""示教轨迹库 —— v2 落盘 (元数据清单 + 每条一个文件)、条数上限与 HTTP 路由。

判据: 轨迹库的权威副本不随页面源 (端口) 变; 条数上限由 daemon 侧设置强制;
新增/改名/删除只动对应那一条, 不再整库重写。
"""
from __future__ import annotations

import contextlib
import json
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from litearm_studio_daemon import trajectory_store
from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session
from litearm_studio_daemon.trajectory_store import (
    LibraryFullError,
    MAX_TRAJECTORIES,
    MAX_TRAJECTORY_SAMPLES,
    TrajectoryStore,
    default_store_path,
    parse_import_payload,
    validate_library,
    validate_trajectory,
)

VERSION = "9.9.9-test"


def _sample(t, q=(0.0, 0.0, 0.0), dq=(0.0, 0.0, 0.0)):
    return {"t": t, "q": list(q), "dq": list(dq)}


def _trajectory(**overrides):
    traj = {
        "id": "traj-1",
        "name": "示教 1",
        "createdAt": 1700000000000,
        "samples": [_sample(0.0), _sample(0.5), _sample(1.0)],
    }
    traj.update(overrides)
    return traj


def _with_samples(samples):
    return _trajectory(samples=samples)


# ------------------------------------------------------------ 文件位置与存取

def test_default_store_follows_the_env_override(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(trajectory_store.STORE_ENV, str(tmp_path / "custom.json"))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    assert default_store_path() == tmp_path / "custom.json"


def test_default_store_follows_xdg_data_home(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(trajectory_store.STORE_ENV, raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    assert (default_store_path()
            == tmp_path / "data" / "litearm-studio" / "trajectories.json")


def test_default_store_falls_back_to_home_local_share(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(trajectory_store.STORE_ENV, raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    assert (default_store_path()
            == home / ".local" / "share" / "litearm-studio" / "trajectories.json")


def test_store_migrates_a_legacy_config_file_on_load(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(trajectory_store.STORE_ENV, raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    legacy = tmp_path / "cfg" / "litearm-studio" / "trajectories.json"
    legacy.parent.mkdir(parents=True)
    library = [_trajectory()]
    legacy.write_text(json.dumps(library), encoding="utf-8")
    new_path = tmp_path / "data" / "litearm-studio" / "trajectories.json"

    store = TrajectoryStore()
    assert store.list_trajectories() == [{
        "id": "traj-1", "name": "示教 1", "createdAt": 1700000000000,
        "sampleCount": 3, "durationMs": 1000,
    }]
    assert store.get_trajectory("traj-1") == library[0]
    assert new_path.exists()
    manifest = json.loads(new_path.read_text(encoding="utf-8"))
    assert manifest["version"] == 2
    assert not legacy.exists()


def test_store_migrates_a_v1_array_file_into_per_trajectory_files(
        tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    library = [_trajectory()]
    path.write_text(json.dumps(library), encoding="utf-8")
    store = TrajectoryStore(path)
    assert [m["id"] for m in store.list_trajectories()] == ["traj-1"]
    assert store.get_trajectory("traj-1") == library[0]
    manifest = json.loads(path.read_text(encoding="utf-8"))
    assert manifest["version"] == 2
    assert len(list((tmp_path / "trajectories.json.d").iterdir())) == 1


def test_store_does_not_migrate_legacy_file_with_env_override(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(trajectory_store.STORE_ENV, str(tmp_path / "custom.json"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    legacy = tmp_path / "cfg" / "litearm-studio" / "trajectories.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(json.dumps([_trajectory()]), encoding="utf-8")

    assert TrajectoryStore().list_trajectories() == []
    assert legacy.exists()
    assert not (tmp_path / "custom.json").exists()


def test_store_round_trips_single_trajectories(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "trajectories.json"
    store = TrajectoryStore(path)
    first = _trajectory()
    second = _trajectory(id="traj-2", name="第二条")
    meta = store.save_trajectory(first)
    assert meta == {
        "id": "traj-1", "name": "示教 1", "createdAt": 1700000000000,
        "sampleCount": 3, "durationMs": 1000,
    }
    store.save_trajectory(second)
    # 新轨迹排在前面, 与前端 addTrajectory 一致。
    assert [m["id"] for m in store.list_trajectories()] == ["traj-2", "traj-1"]
    assert TrajectoryStore(path).get_trajectory("traj-1") == first
    assert TrajectoryStore(path).get_trajectory("traj-2") == second
    manifest_text = path.read_text(encoding="utf-8")
    assert "示教 1" in manifest_text          # ensure_ascii=False
    assert json.loads(manifest_text)["version"] == 2


def test_store_update_keeps_position_and_refreshes_meta(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    store.save_trajectory(_trajectory())
    store.save_trajectory(_trajectory(id="traj-2", name="第二条"))
    edited = _trajectory(samples=[_sample(0.0), _sample(2.5)])
    store.save_trajectory(edited)
    assert [m["id"] for m in store.list_trajectories()] == ["traj-2", "traj-1"]
    meta = store.list_trajectories()[1]
    assert meta["sampleCount"] == 2
    assert meta["durationMs"] == 2500
    assert store.get_trajectory("traj-1") == edited


def test_store_rename_updates_only_the_manifest(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    store.save_trajectory(_trajectory())
    assert store.rename_trajectory("traj-1", "新名字")["name"] == "新名字"
    assert store.list_trajectories()[0]["name"] == "新名字"
    assert store.get_trajectory("traj-1")["name"] == "新名字"
    assert store.rename_trajectory("missing", "x") is None


def test_store_delete_removes_manifest_entry_and_body(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    store.save_trajectory(_trajectory())
    assert store.delete_trajectory("traj-1") is True
    assert store.list_trajectories() == []
    assert store.get_trajectory("traj-1") is None
    assert list((tmp_path / "trajectories.json.d").iterdir()) == []
    assert store.delete_trajectory("traj-1") is False


def test_store_enforces_max_count_for_new_trajectories_only(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(trajectory_store, "MAX_TRAJECTORIES", 2)
    store = TrajectoryStore(tmp_path / "trajectories.json")
    store.save_trajectory(_trajectory())
    store.save_trajectory(_trajectory(id="traj-2"))
    with pytest.raises(LibraryFullError, match="2"):
        store.save_trajectory(_trajectory(id="traj-3"))
    # 已存在的轨迹可以继续更新, 不加条数。
    store.save_trajectory(_trajectory(name="改名"))
    assert [m["id"] for m in store.list_trajectories()] == ["traj-2", "traj-1"]


def test_store_sanitizes_ids_when_locating_body_files(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    tricky = _trajectory(id="../evil", name="x")
    store.save_trajectory(tricky)
    assert store.get_trajectory("../evil") == tricky
    assert not (tmp_path / "evil.json").exists()
    assert len(list((tmp_path / "trajectories.json.d").iterdir())) == 1


def test_store_returns_empty_when_the_file_is_missing(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "missing.json")
    assert store.list_trajectories() == []
    assert store.get_trajectory("traj-1") is None


def test_store_reads_corrupt_json_as_empty_without_losing_the_file(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "trajectories.json"
    path.write_text("{ 这不是 JSON", encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.trajectory_store"):
        assert TrajectoryStore(path).list_trajectories() == []
    assert path.read_text(encoding="utf-8") == "{ 这不是 JSON"
    assert any("trajectories.json" in record.message for record in caplog.records)


@pytest.mark.parametrize("stored", [
    {"trajectories": []},                       # 根不是数组, 也没有 version
    "not a list",
    [{"id": ""}],                               # 旧格式条目形状不对
    [_trajectory(samples=[_sample(0.0)])],      # 采样点不足 2 个
    {"version": 2, "trajectories": [{"id": "x"}]},
])
def test_store_reads_an_invalid_shape_as_empty(
        tmp_path: Path, stored, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "trajectories.json"
    path.write_text(json.dumps(stored), encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.trajectory_store"):
        assert TrajectoryStore(path).list_trajectories() == []
    assert any("形状不对" in record.message for record in caplog.records)


def test_store_reads_an_unreadable_path_as_empty(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "trajectories.json"
    path.mkdir()
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.trajectory_store"):
        assert TrajectoryStore(path).list_trajectories() == []


def test_store_get_returns_none_when_a_body_file_is_missing_or_corrupt(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    store.save_trajectory(_trajectory())
    body = next((tmp_path / "trajectories.json.d").iterdir())
    body.write_text("{ 坏文件", encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.trajectory_store"):
        assert store.get_trajectory("traj-1") is None
    assert [m["id"] for m in store.list_trajectories()] == ["traj-1"]
    body.unlink()
    assert store.get_trajectory("traj-1") is None


def test_save_failure_propagates_and_leaves_no_temp_file(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "trajectories.json"
    path.write_text("[]\n", encoding="utf-8")

    def boom(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(trajectory_store.os, "replace", boom)
    with pytest.raises(OSError):
        TrajectoryStore(path).save_trajectory(_trajectory())
    assert path.read_text(encoding="utf-8") == "[]\n"
    # 原文件没被半截写入; 临时文件已清理 (只可能留下空的采样点目录)。
    assert [p.name for p in tmp_path.iterdir() if p.is_file()] == ["trajectories.json"]
    bodies = tmp_path / "trajectories.json.d"
    assert not bodies.exists() or list(bodies.iterdir()) == []


def test_store_handles_concurrent_writes(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    errors = []

    def worker(index: int) -> None:
        try:
            for n in range(10):
                store.save_trajectory(
                    _trajectory(id=f"traj-{index}-{n}"))
        except Exception as exc:            # pragma: no cover - 失败时打印原因
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []
    assert len(store.list_trajectories()) == 40


# ------------------------------------------------------------------ 导入

def test_import_trajectories_adds_new_ids_on_collision_and_prepends(
        tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    store.save_trajectory(_trajectory())
    imported = store.import_trajectories(
        [_trajectory(id="traj-1", name="导入"), _trajectory(id="fresh", name="新")])
    assert [m["id"] for m in store.list_trajectories()] == [
        imported[0]["id"], "fresh", "traj-1"]
    assert imported[0]["id"] != "traj-1"
    assert store.get_trajectory("traj-1")["name"] == "示教 1"


def test_import_trajectories_rejects_whole_batch_over_limit(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(trajectory_store, "MAX_TRAJECTORIES", 2)
    store = TrajectoryStore(tmp_path / "trajectories.json")
    store.save_trajectory(_trajectory())
    with pytest.raises(LibraryFullError):
        store.import_trajectories(
            [_trajectory(id="a"), _trajectory(id="b")])
    assert [m["id"] for m in store.list_trajectories()] == ["traj-1"]


def test_import_trajectories_rejects_invalid_items_without_writing(
        tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    with pytest.raises(ValueError, match="第 2 条轨迹"):
        store.import_trajectories(
            [_trajectory(id="good"), _with_samples([_sample(0.0)])])
    assert store.list_trajectories() == []


def test_parse_import_payload_accepts_wrapper_array_and_rejects_junk() -> None:
    traj = _trajectory()
    assert parse_import_payload([traj]) == [traj]
    assert parse_import_payload({"trajectories": [traj]}) == [traj]
    for bad in ([], {"trajectories": []}, "x", {}, {"trajectories": {}}):
        with pytest.raises(ValueError):
            parse_import_payload(bad)


# ------------------------------------------------------------------ 校验

def test_validate_trajectory_accepts_and_normalizes_a_valid_trajectory() -> None:
    traj = _trajectory(extra="junk")
    traj["samples"][0]["note"] = "drop me"
    out = validate_trajectory(traj)
    assert out == _trajectory()
    assert set(out) == {"id", "name", "createdAt", "samples"}
    assert set(out["samples"][0]) == {"t", "q", "dq"}


def test_validate_library_accepts_a_configured_count_cap() -> None:
    library = [_trajectory(id=f"traj-{i}") for i in range(3)]
    assert len(validate_library(library, max_count=3)) == 3
    with pytest.raises(ValueError, match="2"):
        validate_library(library, max_count=2)


def test_validate_library_accepts_up_to_the_sample_cap() -> None:
    samples = [{"t": float(i), "q": [0.0], "dq": [0.0]}
               for i in range(MAX_TRAJECTORY_SAMPLES)]
    assert len(validate_library([_with_samples(samples)])[0]["samples"]) == (
        MAX_TRAJECTORY_SAMPLES)


@pytest.mark.parametrize("value", [None, {}, "x", 1])
def test_validate_library_rejects_non_lists(value) -> None:
    with pytest.raises(ValueError, match="数组"):
        validate_library(value)


def test_validate_library_rejects_too_many_samples() -> None:
    samples = [{"t": float(i), "q": [0.0], "dq": [0.0]}
               for i in range(MAX_TRAJECTORY_SAMPLES + 1)]
    with pytest.raises(ValueError, match=str(MAX_TRAJECTORY_SAMPLES)):
        validate_library([_with_samples(samples)])


@pytest.mark.parametrize("traj", [
    "not an object",
    _trajectory(id=""),
    _trajectory(id="   "),
    _trajectory(id=123),
    _trajectory(name=123),
    _trajectory(name=None),
    _trajectory(createdAt=True),
    _trajectory(createdAt=float("nan")),
    _trajectory(createdAt=float("inf")),
    _trajectory(createdAt="1700000000000"),
    _trajectory(createdAt=10 ** 400),
    _trajectory(samples="nope"),
    _trajectory(samples=[_sample(0.0)]),
    _trajectory(samples=[_sample(0.0), "not a sample"]),
])
def test_validate_library_rejects_a_malformed_trajectory(traj) -> None:
    with pytest.raises(ValueError):
        validate_library([traj])


@pytest.mark.parametrize("samples", [
    [_sample(0.0), _sample(-0.1)],                      # 负数 t
    [_sample(0.0), _sample(0.0)],                       # t 不严格递增 (相等)
    [_sample(0.0), _sample(0.5), _sample(0.4)],         # t 倒退
    [_sample(True), _sample(1.0)],                      # bool 不是数值
    [_sample(float("nan")), _sample(1.0)],
    [_sample(0.0), _sample(float("inf"))],
    [_sample(0.0, q=(), dq=()), _sample(1.0)],          # q 为空
    [_sample(0.0, q=(0.0,), dq=()), _sample(1.0)],      # dq 为空
    [_sample(0.0, q=(0.0, 0.0), dq=(0.0,)), _sample(1.0)],   # q/dq 长度不一致
    [_sample(0.0, q=(True,), dq=(0.0,)), _sample(1.0)],      # q 里有 bool
    [_sample(0.0, q=(float("nan"),), dq=(0.0,)), _sample(1.0)],
    [_sample(0.0, q=(0.0,), dq=(float("inf"),)), _sample(1.0)],
    [_sample(0.0, q=(0.0, 0.0), dq=(0.0, 0.0)),
     _sample(1.0, q=(0.0, 0.0, 0.0), dq=(0.0, 0.0, 0.0))],  # 关节数不一致
])
def test_validate_library_rejects_bad_samples(samples) -> None:
    with pytest.raises(ValueError):
        validate_library([_with_samples(samples)])


# ------------------------------------------------------- `/api/trajectories*`

@contextlib.contextmanager
def _client(store, **kwargs):
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"),
                     trajectories=store, **kwargs)
    try:
        with TestClient(app) as client:
            yield client
    finally:
        session.close()


def test_api_get_returns_an_empty_library_and_creates_no_file(
        tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    with _client(TrajectoryStore(path)) as client:
        response = client.get("/api/trajectories")
    assert response.status_code == 200
    assert response.json() == {
        "ok": True, "trajectories": [], "maxTrajectories": MAX_TRAJECTORIES}
    assert response.headers["cache-control"] == "no-store"
    assert not path.exists()


def test_api_put_then_get_round_trips(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    library = [_trajectory()]
    with _client(TrajectoryStore(path)) as client:
        saved = client.put("/api/trajectories/traj-1",
                           json={"trajectory": library[0]})
        assert saved.status_code == 200
        assert saved.json() == {"ok": True, "trajectory": {
            "id": "traj-1", "name": "示教 1", "createdAt": 1700000000000,
            "sampleCount": 3, "durationMs": 1000,
        }}
        listed = client.get("/api/trajectories")
        single = client.get("/api/trajectories/traj-1")
    assert listed.json()["trajectories"] == [saved.json()["trajectory"]]
    assert listed.json()["maxTrajectories"] == MAX_TRAJECTORIES
    assert single.json() == {"ok": True, "trajectory": library[0]}
    assert TrajectoryStore(path).get_trajectory("traj-1") == library[0]


def test_api_put_round_trips_an_edited_trimmed_trajectory(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    edited = _trajectory(samples=[
        _sample(0.3, q=(0.25, 0.0, -0.1), dq=(0.0, 0.0, 0.0)),
        _sample(1.3, q=(0.5, 0.0, -0.1), dq=(0.2, 0.0, 0.0)),
    ])
    with _client(TrajectoryStore(path)) as client:
        assert client.put("/api/trajectories/traj-1",
                          json={"trajectory": edited}).status_code == 200
        loaded = client.get("/api/trajectories/traj-1")
    assert loaded.json() == {"ok": True, "trajectory": edited}
    assert TrajectoryStore(path).get_trajectory("traj-1") == edited


def test_api_library_survives_a_restart_on_another_port(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    first = _trajectory()
    second = _trajectory(id="traj-2", name="第二条")
    with _client(TrajectoryStore(path)) as client:
        assert client.put("/api/trajectories/traj-1",
                          json={"trajectory": first}).status_code == 200
        assert client.put("/api/trajectories/traj-2",
                          json={"trajectory": second}).status_code == 200
    with _client(TrajectoryStore(path)) as client:
        listed = client.get("/api/trajectories").json()
        single = client.get("/api/trajectories/traj-1").json()
    assert [m["id"] for m in listed["trajectories"]] == ["traj-2", "traj-1"]
    assert single == {"ok": True, "trajectory": first}


def test_api_default_store_uses_env_override_and_touches_disk_lazily(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "cfg" / "trajectories.json"
    monkeypatch.setenv(trajectory_store.STORE_ENV, str(path))
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        assert not path.exists()          # 构造 app 不碰磁盘
        with TestClient(app) as client:
            assert client.get("/api/trajectories").json() == {
                "ok": True, "trajectories": [],
                "maxTrajectories": MAX_TRAJECTORIES}
            assert not path.exists()      # 读一份不存在的库也不建文件
            saved = client.put("/api/trajectories/traj-1",
                               json={"trajectory": _trajectory()})
            assert saved.status_code == 200
    finally:
        session.close()
    assert TrajectoryStore(path).get_trajectory("traj-1") == _trajectory()


@pytest.mark.parametrize("method,url,payload", [
    ("get", "/api/trajectories", None),
    ("put", "/api/trajectories/traj-1", {"trajectory": _trajectory()}),
    ("patch", "/api/trajectories/traj-1", {"name": "x"}),
    ("delete", "/api/trajectories/traj-1", None),
    ("post", "/api/trajectories/import", {"content": "[]"}),
    ("post", "/api/trajectories/export", {"ids": ["traj-1"], "format": "json"}),
])
def test_api_refuses_another_origin(
        tmp_path: Path, method, url, payload) -> None:
    path = tmp_path / "trajectories.json"
    with _client(TrajectoryStore(path)) as client:
        kwargs = {"json": payload} if payload is not None else {}
        response = getattr(client, method)(
            url, headers={"Origin": "http://evil.example"}, **kwargs)
    assert response.status_code == 403
    assert response.json() == {"ok": False, "error": "cross-origin"}
    assert not path.exists()


def test_api_accepts_the_same_origin_from_the_served_page(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    headers = {"Origin": "http://127.0.0.1:8766", "Host": "127.0.0.1:8766"}
    with _client(TrajectoryStore(path)) as client:
        put = client.put("/api/trajectories/traj-1",
                         json={"trajectory": _trajectory()}, headers=headers)
        get = client.get("/api/trajectories", headers=headers)
    assert put.status_code == 200
    assert get.status_code == 200
    assert [m["id"] for m in get.json()["trajectories"]] == ["traj-1"]


def test_api_rejects_bad_json(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    with _client(TrajectoryStore(path)) as client:
        response = client.put("/api/trajectories/traj-1", content=b"{not json")
    assert response.status_code == 400
    assert response.json() == {"ok": False, "error": "bad-json"}
    assert not path.exists()


@pytest.mark.parametrize("payload", [
    [],
    {},
    {"trajectory": "nope"},
    {"trajectory": _trajectory(id="")},
    {"trajectory": _with_samples([_sample(0.0)])},
    {"trajectory": _with_samples([_sample(0.0), _sample(0.0)])},
])
def test_api_rejects_a_wrong_shape_or_invalid_trajectory(
        tmp_path: Path, payload) -> None:
    path = tmp_path / "trajectories.json"
    with _client(TrajectoryStore(path)) as client:
        response = client.put("/api/trajectories/traj-1", json=payload)
    assert response.status_code == 400
    body = response.json()
    assert body["ok"] is False
    assert body["error"] == "bad-request"
    assert body["detail"]
    assert not path.exists()


def test_api_rejects_a_mismatched_path_id(tmp_path: Path) -> None:
    with _client(TrajectoryStore(tmp_path / "t.json")) as client:
        response = client.put("/api/trajectories/other",
                              json={"trajectory": _trajectory()})
    assert response.status_code == 400
    assert response.json()["error"] == "bad-request"


def test_api_rejects_an_oversize_body(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(trajectory_store, "MAX_TRAJECTORY_BYTES", 16)
    with _client(TrajectoryStore(tmp_path / "t.json")) as client:
        response = client.put("/api/trajectories/traj-1",
                              content=b'{"trajectory":{}}' + b" " * 64)
    assert response.status_code == 413
    assert response.json() == {"ok": False, "error": "too-large"}


def test_api_rejects_an_oversize_body_even_without_a_content_length(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(trajectory_store, "MAX_TRAJECTORY_BYTES", 16)
    payload = b'{"trajectory":{}}' + b" " * 64

    def chunks():
        yield payload[:10]
        yield payload[10:]

    with _client(TrajectoryStore(tmp_path / "t.json")) as client:
        response = client.put("/api/trajectories/traj-1", content=chunks())
    assert response.status_code == 413
    assert response.json() == {"ok": False, "error": "too-large"}


def test_api_rename_and_delete_trajectories(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    with _client(store) as client:
        client.put("/api/trajectories/traj-1", json={"trajectory": _trajectory()})
        renamed = client.patch("/api/trajectories/traj-1", json={"name": "改名"})
        assert renamed.status_code == 200
        assert renamed.json()["trajectory"]["name"] == "改名"
        assert client.get("/api/trajectories/traj-1").json()["trajectory"]["name"] == "改名"
        assert client.patch("/api/trajectories/missing",
                            json={"name": "x"}).status_code == 404
        deleted = client.delete("/api/trajectories/traj-1")
        assert deleted.json() == {"ok": True, "deleted": True}
        assert client.get("/api/trajectories/traj-1").status_code == 404
        assert client.delete("/api/trajectories/traj-1").json()["deleted"] is False


def test_api_enforces_the_fixed_trajectory_limit(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(trajectory_store, "MAX_TRAJECTORIES", 1)
    store = TrajectoryStore(tmp_path / "trajectories.json")
    with _client(store) as client:
        assert client.put("/api/trajectories/traj-1",
                          json={"trajectory": _trajectory()}).status_code == 200
        full = client.put("/api/trajectories/traj-2",
                          json={"trajectory": _trajectory(id="traj-2")})
        assert full.status_code == 409
        assert full.json()["error"] == "library-full"
        # 更新已有轨迹不占新条数。
        assert client.put("/api/trajectories/traj-1",
                          json={"trajectory": _trajectory(name="改名")}).status_code == 200
        assert client.get("/api/trajectories").json()["maxTrajectories"] == 1


def test_api_imports_from_content_and_path(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    wrapper = {"format": "litearm-studio.trajectories", "version": 1,
               "trajectories": [_trajectory(), _trajectory(id="traj-2", name="二")]}
    with _client(store) as client:
        from_content = client.post("/api/trajectories/import",
                                   json={"content": json.dumps(wrapper)})
        assert from_content.status_code == 200
        assert len(from_content.json()["imported"]) == 2
        source = tmp_path / "library.json"
        source.write_text(json.dumps([_trajectory(id="traj-3", name="三")]),
                          encoding="utf-8")
        from_path = client.post("/api/trajectories/import",
                                json={"path": str(source)})
        assert from_path.status_code == 200
        assert from_path.json()["imported"][0]["id"] == "traj-3"
        listed = client.get("/api/trajectories").json()["trajectories"]
    assert len(listed) == 3
    assert listed[0]["id"] == "traj-3"


def test_api_import_errors(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(trajectory_store, "MAX_TRAJECTORIES", 1)
    store = TrajectoryStore(tmp_path / "trajectories.json")
    with _client(store) as client:
        client.put("/api/trajectories/traj-1", json={"trajectory": _trajectory()})
        too_many = client.post("/api/trajectories/import", json={
            "content": json.dumps([_trajectory(id="traj-9")])})
        assert too_many.status_code == 409
        assert too_many.json()["error"] == "library-full"
        invalid_json = client.post("/api/trajectories/import",
                                   json={"content": "{not json"})
        assert invalid_json.status_code == 400
        bad_items = client.post("/api/trajectories/import", json={
            "content": json.dumps([_with_samples([_sample(0.0)])])})
        assert bad_items.status_code == 400
        missing_path = client.post("/api/trajectories/import",
                                   json={"path": str(tmp_path / "missing.json")})
        assert missing_path.status_code == 400
        no_source = client.post("/api/trajectories/import", json={})
        assert no_source.status_code == 400
    assert [m["id"] for m in store.list_trajectories()] == ["traj-1"]


def test_api_export_writes_json_to_the_chosen_path(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    second = _trajectory(id="traj-2", name="第二条")
    target_json = tmp_path / "out.json"
    with _client(store, save_path=lambda _name: str(target_json)) as client:
        client.put("/api/trajectories/traj-1", json={"trajectory": _trajectory()})
        client.put("/api/trajectories/traj-2", json={"trajectory": second})
        response = client.post("/api/trajectories/export",
                               json={"ids": ["traj-2", "traj-1"], "format": "json"})
        assert response.status_code == 200
        assert response.json()["saved"] is True
        assert response.json()["exported"] == 2
    data = json.loads(target_json.read_text(encoding="utf-8"))
    assert data["format"] == "litearm-studio.trajectories"
    assert [t["id"] for t in data["trajectories"]] == ["traj-2", "traj-1"]
    assert data["trajectories"][0]["samples"] == second["samples"]


def test_api_export_reports_no_window_cancel_and_bad_requests(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    with _client(store) as client:
        client.put("/api/trajectories/traj-1", json={"trajectory": _trajectory()})
        assert client.post("/api/trajectories/export",
                           json={"ids": ["traj-1"]}).json() == {
            "ok": True, "saved": False, "reason": "no-window"}
        assert client.post("/api/trajectories/export",
                           json={"ids": ["missing"]}).status_code == 404
        assert client.post("/api/trajectories/export",
                           json={"ids": ["traj-1"], "format": "csv"}).status_code == 400
        assert client.post("/api/trajectories/export", json={"ids": []}).status_code == 400
    with _client(store, save_path=lambda _name: None) as client:
        assert client.post("/api/trajectories/export",
                           json={"ids": ["traj-1"]}).json() == {
            "ok": True, "saved": False, "reason": "cancelled"}
    bad_target = tmp_path / "missing-dir" / "out.json"
    with _client(store, save_path=lambda _name: str(bad_target)) as client:
        response = client.post("/api/trajectories/export",
                               json={"ids": ["traj-1"], "format": "json"})
        assert response.status_code == 500
        assert response.json()["error"] == "write-failed"


def test_api_reports_a_failed_write(tmp_path: Path) -> None:
    class _FailingStore:
        def save_trajectory(self, raw):
            raise OSError("disk full")

    with _client(_FailingStore()) as client:
        response = client.put("/api/trajectories/traj-1",
                              json={"trajectory": _trajectory()})
    assert response.status_code == 500
    body = response.json()
    assert body["ok"] is False
    assert body["error"] == "write-failed"
    assert "disk full" in body["detail"]
