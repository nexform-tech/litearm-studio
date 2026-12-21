"""示教轨迹库 —— 落盘 (与端口无关)、校验, 以及 `/api/trajectories` 两条路由。

顶在那条 review 意见上的判据只有一条: 轨迹库的权威副本不随页面源 (端口) 变。于是
这里既量 `TrajectoryStore` 的文件读写/坏文件容错, 也量两个指向同一路径的 app 实例
(模拟 daemon 换端口/重启) 能读到对方写下的那份库。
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
    MAX_TRAJECTORIES,
    MAX_TRAJECTORY_SAMPLES,
    TrajectoryStore,
    default_store_path,
    validate_library,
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
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    assert default_store_path() == tmp_path / "custom.json"


def test_default_store_follows_xdg_config_home(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(trajectory_store.STORE_ENV, raising=False)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    assert (default_store_path()
            == tmp_path / "cfg" / "litearm-studio" / "trajectories.json")


def test_default_store_falls_back_to_home_config(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(trajectory_store.STORE_ENV, raising=False)
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    assert default_store_path() == home / ".config" / "litearm-studio" / "trajectories.json"


def test_store_round_trips_the_library(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "trajectories.json"
    library = [_trajectory(), _trajectory(id="traj-2", name="第二条")]
    TrajectoryStore(path).save(library)
    # 另一个实例读同一份文件 —— 这就是"重启/换端口之后还在"那条要求。
    assert TrajectoryStore(path).load() == library
    text = path.read_text(encoding="utf-8")
    assert "示教 1" in text                  # ensure_ascii=False: 中文原样落盘
    assert json.loads(text) == library


def test_store_returns_empty_when_the_file_is_missing(tmp_path: Path) -> None:
    assert TrajectoryStore(tmp_path / "missing.json").load() == []


def test_store_returns_a_fresh_copy_on_each_load(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    store = TrajectoryStore(path)
    store.save([_trajectory()])
    first = store.load()
    first[0]["name"] = "改坏了"
    first[0]["samples"][0]["q"][0] = 99.0
    assert store.load() == [_trajectory()]


def test_store_reads_corrupt_json_as_empty_without_losing_the_file(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "trajectories.json"
    path.write_text("{ 这不是 JSON", encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.trajectory_store"):
        assert TrajectoryStore(path).load() == []
    assert path.read_text(encoding="utf-8") == "{ 这不是 JSON"
    assert any("trajectories.json" in record.message for record in caplog.records)


@pytest.mark.parametrize("stored", [
    {"trajectories": []},                       # 根不是数组
    "not a list",
    [{"id": ""}],                               # 条目形状不对
    [_trajectory(samples=[_sample(0.0)])],      # 采样点不足 2 个
])
def test_store_reads_an_invalid_shape_as_empty(
        tmp_path: Path, stored, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "trajectories.json"
    path.write_text(json.dumps(stored), encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.trajectory_store"):
        assert TrajectoryStore(path).load() == []
    assert any("形状不对" in record.message for record in caplog.records)


def test_store_reads_an_unreadable_path_as_empty(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    """路径是个目录 (或权限不够): 读不了就按空库, 不抛。"""
    path = tmp_path / "trajectories.json"
    path.mkdir()
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.trajectory_store"):
        assert TrajectoryStore(path).load() == []


def test_save_failure_propagates_and_leaves_no_temp_file(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "trajectories.json"
    path.write_text("[]\n", encoding="utf-8")

    def boom(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(trajectory_store.os, "replace", boom)
    with pytest.raises(OSError):
        TrajectoryStore(path).save([_trajectory()])
    # 原文件没被半截写入, 临时文件也清掉了。
    assert path.read_text(encoding="utf-8") == "[]\n"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["trajectories.json"]


def test_store_handles_concurrent_save_and_load(tmp_path: Path) -> None:
    store = TrajectoryStore(tmp_path / "trajectories.json")
    store.save([_trajectory()])
    errors = []

    def worker(index: int) -> None:
        try:
            for _ in range(20):
                store.load()
                store.save([_trajectory(id=f"traj-{index}")])
        except Exception as exc:            # pragma: no cover - 失败时打印原因
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []
    loaded = store.load()
    assert len(loaded) == 1
    assert loaded[0]["id"] in {f"traj-{i}" for i in range(4)}


# ------------------------------------------------------------------ 校验

def test_validate_library_accepts_and_normalizes_a_valid_library() -> None:
    traj = _trajectory(extra="junk")
    traj["samples"][0]["note"] = "drop me"
    out = validate_library([traj])
    assert out == [_trajectory()]
    assert set(out[0]) == {"id", "name", "createdAt", "samples"}
    assert set(out[0]["samples"][0]) == {"t", "q", "dq"}


def test_validate_library_allows_an_empty_name() -> None:
    assert validate_library([_trajectory(name="")])[0]["name"] == ""


def test_validate_library_preserves_and_sorts_events() -> None:
    traj = _trajectory(events=[
        {"sampleIndex": 2, "action": "release"},
        {"sampleIndex": 0, "action": "grasp", "forceN": 20},
        {"sampleIndex": 1, "action": "grasp", "forceN": 0},
    ])
    out = validate_library([traj])
    assert out[0]["events"] == [
        {"sampleIndex": 0, "action": "grasp", "forceN": 20.0},
        {"sampleIndex": 1, "action": "grasp", "forceN": 0.0},
        {"sampleIndex": 2, "action": "release"},
    ]
    # Empty events are canonicalised away: old trajectories keep their shape.
    assert "events" not in validate_library(
        [_trajectory(events=[])])[0]
    assert "events" not in validate_library([_trajectory()])[0]


@pytest.mark.parametrize("events", [
    "nope",
    [None],
    [{"sampleIndex": 0, "action": "pinch", "forceN": 10}],
    [{"sampleIndex": 3, "action": "grasp", "forceN": 10}],
    [{"sampleIndex": 0, "action": "grasp"}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": -1}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": 41}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": float("nan")}],
    [{"sampleIndex": 0, "action": "release", "forceN": 10}],
])
def test_validate_library_rejects_bad_events(events) -> None:
    with pytest.raises(ValueError, match="events"):
        validate_library([_trajectory(events=events)])


def test_store_loads_old_library_without_events_unchanged(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    old = [_trajectory()]
    path.write_text(json.dumps(old), encoding="utf-8")
    loaded = TrajectoryStore(path).load()
    assert loaded == old
    assert "events" not in loaded[0]


def test_store_round_trips_events_across_restart(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    library = [_trajectory(events=[
        {"sampleIndex": 1, "action": "grasp", "forceN": 12.5},
        {"sampleIndex": 2, "action": "release"},
    ])]
    TrajectoryStore(path).save(validate_library(library))
    loaded = TrajectoryStore(path).load()
    assert loaded == validate_library(library)
    assert loaded[0]["events"][0]["forceN"] == 12.5


def test_api_round_trips_events_and_keeps_old_entries(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    path.write_text(json.dumps([_trajectory()]), encoding="utf-8")
    with _client(TrajectoryStore(path)) as client:
        old = client.get("/api/trajectories").json()["trajectories"]
        assert old == [_trajectory()]
        with_events = _trajectory(id="traj-events", name="带夹爪事件", events=[
            {"sampleIndex": 2, "action": "release"},
            {"sampleIndex": 1, "action": "grasp", "forceN": 20},
        ])
        saved = client.put("/api/trajectories",
                           json={"trajectories": [old[0], with_events]})
        assert saved.status_code == 200
        loaded = client.get("/api/trajectories").json()["trajectories"]
    assert loaded[0] == _trajectory()
    assert loaded[1]["events"] == [
        {"sampleIndex": 1, "action": "grasp", "forceN": 20.0},
        {"sampleIndex": 2, "action": "release"},
    ]
    with _client(TrajectoryStore(path)) as client:
        again = client.get("/api/trajectories").json()["trajectories"]
    assert again == loaded


def test_validate_library_accepts_edited_deleted_and_trimmed_samples() -> None:
    """逐点编辑、删除、裁剪首尾后的轨迹仍满足线上模型（时间戳保留、首点可 > 0）。"""
    edited = _trajectory(samples=[
        _sample(0.25, q=(0.2, -0.1, 0.0), dq=(0.4, -0.2, 0.0)),
        _sample(0.75, q=(0.3, -0.05, 0.0), dq=(0.2, 0.1, 0.0)),
    ])
    out = validate_library([edited])
    assert out == [edited]
    assert set(out[0]["samples"][0]) == {"t", "q", "dq"}


def test_validate_library_accepts_up_to_the_trajectory_cap() -> None:
    library = [_trajectory(id=f"traj-{i}") for i in range(MAX_TRAJECTORIES)]
    assert len(validate_library(library)) == MAX_TRAJECTORIES


def test_validate_library_accepts_up_to_the_sample_cap() -> None:
    samples = [{"t": float(i), "q": [0.0], "dq": [0.0]}
               for i in range(MAX_TRAJECTORY_SAMPLES)]
    assert len(validate_library([_with_samples(samples)])[0]["samples"]) == (
        MAX_TRAJECTORY_SAMPLES)


@pytest.mark.parametrize("value", [
    None, {}, "x", 1,
])
def test_validate_library_rejects_non_lists(value) -> None:
    with pytest.raises(ValueError, match="数组"):
        validate_library(value)


def test_validate_library_rejects_too_many_trajectories() -> None:
    library = [_trajectory(id=f"traj-{i}") for i in range(MAX_TRAJECTORIES + 1)]
    with pytest.raises(ValueError, match=str(MAX_TRAJECTORIES)):
        validate_library(library)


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


# ------------------------------------------------------- `/api/trajectories`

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


def test_api_get_returns_an_empty_library_and_creates_no_file(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    with _client(TrajectoryStore(path)) as client:
        response = client.get("/api/trajectories")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "trajectories": []}
    assert response.headers["cache-control"] == "no-store"
    assert not path.exists()


def test_api_put_then_get_round_trips(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    library = [_trajectory()]
    with _client(TrajectoryStore(path)) as client:
        saved = client.put("/api/trajectories", json={"trajectories": library})
        assert saved.status_code == 200
        assert saved.json() == {"ok": True}
        loaded = client.get("/api/trajectories")
    assert loaded.status_code == 200
    assert loaded.json() == {"ok": True, "trajectories": library}
    assert TrajectoryStore(path).load() == library


def test_api_put_round_trips_an_edited_trimmed_trajectory(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    edited = _trajectory(samples=[
        _sample(0.3, q=(0.25, 0.0, -0.1), dq=(0.0, 0.0, 0.0)),
        _sample(1.3, q=(0.5, 0.0, -0.1), dq=(0.2, 0.0, 0.0)),
    ])
    with _client(TrajectoryStore(path)) as client:
        saved = client.put("/api/trajectories", json={"trajectories": [edited]})
        assert saved.status_code == 200
        loaded = client.get("/api/trajectories")
    assert loaded.status_code == 200
    assert loaded.json() == {"ok": True, "trajectories": [edited]}
    assert TrajectoryStore(path).load() == [edited]


def test_api_library_survives_a_restart_on_another_port(tmp_path: Path) -> None:
    """换一个 app + 新 store 指到同一路径 = daemon 重启/换端口; 轨迹仍在。"""
    path = tmp_path / "trajectories.json"
    library = [_trajectory(), _trajectory(id="traj-2", name="第二条")]
    with _client(TrajectoryStore(path)) as client:
        assert client.put("/api/trajectories",
                          json={"trajectories": library}).status_code == 200
    with _client(TrajectoryStore(path)) as client:
        response = client.get("/api/trajectories")
    assert response.json() == {"ok": True, "trajectories": library}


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
                "ok": True, "trajectories": []}
            assert not path.exists()      # 读一份不存在的库也不建文件
            saved = client.put("/api/trajectories",
                               json={"trajectories": [_trajectory()]})
            assert saved.status_code == 200
    finally:
        session.close()
    assert TrajectoryStore(path).load() == [_trajectory()]


def test_api_refuses_another_origin_for_get_and_put(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    with _client(TrajectoryStore(path)) as client:
        get = client.get("/api/trajectories",
                         headers={"Origin": "http://evil.example"})
        put = client.put("/api/trajectories",
                         json={"trajectories": [_trajectory()]},
                         headers={"Origin": "http://evil.example"})
    assert get.status_code == 403
    assert get.json() == {"ok": False, "error": "cross-origin"}
    assert put.status_code == 403
    assert put.json() == {"ok": False, "error": "cross-origin"}
    assert not path.exists()


def test_api_accepts_the_same_origin_from_the_served_page(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    headers = {"Origin": "http://127.0.0.1:8766", "Host": "127.0.0.1:8766"}
    with _client(TrajectoryStore(path)) as client:
        put = client.put("/api/trajectories",
                         json={"trajectories": [_trajectory()]}, headers=headers)
        get = client.get("/api/trajectories", headers=headers)
    assert put.status_code == 200
    assert get.status_code == 200
    assert get.json()["trajectories"] == [_trajectory()]


def test_api_rejects_bad_json(tmp_path: Path) -> None:
    path = tmp_path / "trajectories.json"
    with _client(TrajectoryStore(path)) as client:
        response = client.put("/api/trajectories", content=b"{not json")
    assert response.status_code == 400
    assert response.json() == {"ok": False, "error": "bad-json"}
    assert not path.exists()


@pytest.mark.parametrize("payload", [
    [],
    {},
    {"trajectories": "nope"},
    {"trajectories": [_trajectory(id="")]},
    {"trajectories": [_with_samples([_sample(0.0)])]},
    {"trajectories": [_with_samples([_sample(0.0), _sample(0.0)])]},
])
def test_api_rejects_a_wrong_shape_or_invalid_library(tmp_path: Path, payload) -> None:
    path = tmp_path / "trajectories.json"
    with _client(TrajectoryStore(path)) as client:
        response = client.put("/api/trajectories", json=payload)
    assert response.status_code == 400
    body = response.json()
    assert body["ok"] is False
    assert body["error"] == "bad-request"
    assert body["detail"]
    assert not path.exists()


def test_api_rejects_an_oversize_body(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(trajectory_store, "MAX_LIBRARY_BYTES", 16)
    with _client(TrajectoryStore(tmp_path / "t.json")) as client:
        response = client.put("/api/trajectories",
                              content=b'{"trajectories":[]}' + b" " * 64)
    assert response.status_code == 413
    assert response.json() == {"ok": False, "error": "too-large"}


def test_api_rejects_an_oversize_body_even_without_a_content_length(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """没有 `content-length` (分块传输) 时, 读完体照样按字节数拒绝。"""
    monkeypatch.setattr(trajectory_store, "MAX_LIBRARY_BYTES", 16)
    payload = b'{"trajectories":[]}' + b" " * 64

    def chunks():
        yield payload[:10]
        yield payload[10:]

    with _client(TrajectoryStore(tmp_path / "t.json")) as client:
        response = client.put("/api/trajectories", content=chunks())
    assert response.status_code == 413
    assert response.json() == {"ok": False, "error": "too-large"}


def test_api_reports_a_failed_write(tmp_path: Path) -> None:
    class _FailingStore:
        def load(self):
            return []

        def save(self, trajectories):
            raise OSError("disk full")

    with _client(_FailingStore()) as client:
        response = client.put("/api/trajectories",
                              json={"trajectories": [_trajectory()]})
    assert response.status_code == 500
    body = response.json()
    assert body["ok"] is False
    assert body["error"] == "write-failed"
    assert "disk full" in body["detail"]
