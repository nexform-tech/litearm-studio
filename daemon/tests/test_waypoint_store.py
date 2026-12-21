"""笛卡尔路点列表 —— 落盘 (与端口无关)、校验, 以及 `/api/waypoints` 两条路由。"""
from __future__ import annotations

import contextlib
import json
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from litearm_studio_daemon import waypoint_store
from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session
from litearm_studio_daemon.waypoint_store import (
    MAX_WAYPOINTS,
    WaypointStore,
    default_store_path,
    validate_poses,
)

VERSION = "9.9.9-test"


def _pose(x: float = 0.1) -> list[float]:
    return [x, 0.2, 0.3, 0.0, 1.57, 0.0]


# ------------------------------------------------------------ 文件位置与存取

def test_default_store_follows_the_env_override(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(waypoint_store.STORE_ENV, str(tmp_path / "custom.json"))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    assert default_store_path() == tmp_path / "custom.json"


def test_default_store_follows_xdg_data_home(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(waypoint_store.STORE_ENV, raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    assert default_store_path() == tmp_path / "data" / "litearm-studio" / "waypoints.json"


def test_default_store_falls_back_to_home_data(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(waypoint_store.STORE_ENV, raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    assert default_store_path() == home / ".local" / "share" / "litearm-studio" / "waypoints.json"


def test_store_migrates_the_legacy_config_file_on_first_load(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(waypoint_store.STORE_ENV, raising=False)
    data_dir = tmp_path / "data"
    config_dir = tmp_path / "cfg"
    monkeypatch.setenv("XDG_DATA_HOME", str(data_dir))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(config_dir))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    legacy = config_dir / "litearm-studio" / "waypoints.json"
    legacy.parent.mkdir(parents=True)
    poses = [_pose(0.3), _pose(0.7)]
    legacy.write_text(json.dumps({"poses": poses}), encoding="utf-8")

    assert WaypointStore().load() == poses
    migrated = data_dir / "litearm-studio" / "waypoints.json"
    assert migrated.exists()
    assert json.loads(migrated.read_text(encoding="utf-8")) == {"poses": poses}
    assert not legacy.exists()


def test_store_does_not_migrate_legacy_file_when_env_override_is_set(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    override = tmp_path / "custom.json"
    monkeypatch.setenv(waypoint_store.STORE_ENV, str(override))
    data_dir = tmp_path / "data"
    config_dir = tmp_path / "cfg"
    monkeypatch.setenv("XDG_DATA_HOME", str(data_dir))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(config_dir))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    legacy = config_dir / "litearm-studio" / "waypoints.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(json.dumps({"poses": [_pose(0.9)]}), encoding="utf-8")

    assert WaypointStore().load() == []
    assert legacy.exists()
    assert not (data_dir / "litearm-studio" / "waypoints.json").exists()
    assert not override.exists()


def test_store_round_trips_the_list(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "waypoints.json"
    poses = [_pose(0.1), _pose(0.4)]
    WaypointStore(path).save(poses)
    assert WaypointStore(path).load() == poses
    assert json.loads(path.read_text(encoding="utf-8")) == {"poses": poses}


def test_store_returns_empty_when_the_file_is_missing(tmp_path: Path) -> None:
    assert WaypointStore(tmp_path / "missing.json").load() == []


def test_store_returns_a_fresh_copy_on_each_load(tmp_path: Path) -> None:
    path = tmp_path / "waypoints.json"
    store = WaypointStore(path)
    store.save([_pose()])
    first = store.load()
    first[0][0] = 99.0
    assert store.load() == [_pose()]


def test_store_reads_corrupt_json_as_empty_without_losing_the_file(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "waypoints.json"
    path.write_text("{ 这不是 JSON", encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.waypoint_store"):
        assert WaypointStore(path).load() == []
    assert path.read_text(encoding="utf-8") == "{ 这不是 JSON"
    assert any("waypoints.json" in record.message for record in caplog.records)


@pytest.mark.parametrize("stored", [
    [],
    "not an object",
    {"poses": "nope"},
    {"poses": [[0.0, 0.0]]},
    {"poses": [[True, 0.0, 0.0, 0.0, 0.0, 0.0]]},
])
def test_store_reads_an_invalid_shape_as_empty(
        tmp_path: Path, stored, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "waypoints.json"
    path.write_text(json.dumps(stored), encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.waypoint_store"):
        assert WaypointStore(path).load() == []
    assert any("形状不对" in record.message for record in caplog.records)


def test_store_reads_an_unreadable_path_as_empty(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "waypoints.json"
    path.mkdir()
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.waypoint_store"):
        assert WaypointStore(path).load() == []


def test_save_failure_propagates_and_leaves_no_temp_file(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "waypoints.json"
    path.write_text('{"poses":[]}\n', encoding="utf-8")

    def boom(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(waypoint_store.os, "replace", boom)
    with pytest.raises(OSError):
        WaypointStore(path).save([_pose()])
    assert path.read_text(encoding="utf-8") == '{"poses":[]}\n'
    assert sorted(p.name for p in tmp_path.iterdir()) == ["waypoints.json"]


def test_store_handles_concurrent_save_and_load(tmp_path: Path) -> None:
    store = WaypointStore(tmp_path / "waypoints.json")
    store.save([_pose()])
    errors = []

    def worker(index: int) -> None:
        try:
            for _ in range(20):
                store.load()
                store.save([_pose(float(index))])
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
    assert loaded[0][0] in {float(i) for i in range(4)}


# ------------------------------------------------------------------ 校验

def test_validate_accepts_up_to_the_waypoint_cap() -> None:
    poses = [_pose(float(i)) for i in range(MAX_WAYPOINTS)]
    assert validate_poses(poses) == poses
    assert validate_poses([]) == []


@pytest.mark.parametrize("value", [
    None, {}, "x", 1,
    [_pose() for _ in range(MAX_WAYPOINTS + 1)],
    ["not a pose"],
    [[0.0, 0.0, 0.0, 0.0, 0.0]],
    [[0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]],
    [[True, 0.0, 0.0, 0.0, 0.0, 0.0]],
    [[0.0, None, 0.0, 0.0, 0.0, 0.0]],
    [[0.0, "1", 0.0, 0.0, 0.0, 0.0]],
    [[float("nan"), 0.0, 0.0, 0.0, 0.0, 0.0]],
    [[0.0, float("inf"), 0.0, 0.0, 0.0, 0.0]],
    [[0.0, 10 ** 400, 0.0, 0.0, 0.0, 0.0]],
])
def test_validate_rejects_bad_poses(value) -> None:
    with pytest.raises(ValueError):
        validate_poses(value)


# ------------------------------------------------------- `/api/waypoints`

@contextlib.contextmanager
def _client(store, **kwargs):
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"),
                     waypoints=store, **kwargs)
    try:
        with TestClient(app) as client:
            yield client
    finally:
        session.close()


def test_api_get_returns_an_empty_list_and_creates_no_file(tmp_path: Path) -> None:
    path = tmp_path / "waypoints.json"
    with _client(WaypointStore(path)) as client:
        response = client.get("/api/waypoints")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "poses": []}
    assert response.headers["cache-control"] == "no-store"
    assert not path.exists()


def test_api_put_then_get_round_trips(tmp_path: Path) -> None:
    path = tmp_path / "waypoints.json"
    poses = [_pose(0.1), _pose(0.4)]
    with _client(WaypointStore(path)) as client:
        saved = client.put("/api/waypoints", json={"poses": poses})
        assert saved.status_code == 200
        assert saved.json() == {"ok": True}
        loaded = client.get("/api/waypoints")
    assert loaded.status_code == 200
    assert loaded.json() == {"ok": True, "poses": poses}
    assert WaypointStore(path).load() == poses


def test_api_list_survives_a_restart_on_another_port(tmp_path: Path) -> None:
    path = tmp_path / "waypoints.json"
    poses = [_pose(0.2)]
    with _client(WaypointStore(path)) as client:
        assert client.put("/api/waypoints", json={"poses": poses}).status_code == 200
    with _client(WaypointStore(path)) as client:
        response = client.get("/api/waypoints")
    assert response.json() == {"ok": True, "poses": poses}


def test_api_refuses_another_origin_for_get_and_put(tmp_path: Path) -> None:
    path = tmp_path / "waypoints.json"
    headers = {"Origin": "http://evil.example"}
    with _client(WaypointStore(path)) as client:
        get = client.get("/api/waypoints", headers=headers)
        put = client.put("/api/waypoints", json={"poses": [_pose()]}, headers=headers)
    assert get.status_code == 403
    assert put.status_code == 403
    assert not path.exists()


def test_api_rejects_bad_json_and_bad_shape(tmp_path: Path) -> None:
    path = tmp_path / "waypoints.json"
    with _client(WaypointStore(path)) as client:
        bad_json = client.put("/api/waypoints", content=b"{not json")
        assert bad_json.status_code == 400
        assert bad_json.json()["error"] == "bad-json"
        for payload in ([], {}, {"poses": "nope"}, {"poses": [[0.0]]},
                        {"poses": [[True, 0.0, 0.0, 0.0, 0.0, 0.0]]}):
            response = client.put("/api/waypoints", json=payload)
            assert response.status_code == 400, payload
    assert not path.exists()


def test_api_rejects_too_large_body(tmp_path: Path) -> None:
    path = tmp_path / "waypoints.json"
    big = {"poses": [], "pad": "x" * (waypoint_store.MAX_POSES_BYTES + 100)}
    with _client(WaypointStore(path)) as client:
        response = client.put("/api/waypoints", json=big)
    assert response.status_code == 413
    assert not path.exists()
