"""就绪/折叠姿态 —— 落盘 (与端口无关)、校验, 以及 `/api/ready-pose` 两条路由。"""
from __future__ import annotations

import contextlib
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from litearm_studio_daemon import ready_pose_store
from litearm_studio_daemon.ready_pose_store import (
    DEFAULT_JOINTS,
    MAX_BODY_BYTES,
    ReadyPoseStore,
    default_store_path,
    resolve_ready_pose,
    validate_joints,
    validate_pose,
)
from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session

VERSION = "9.9.9-test"
CUSTOM = {"version": 1, "custom": True, "joints": [0.1, -0.2, 0.3]}
DEFAULT = {"version": 1, "custom": False}


def test_default_store_path_follows_env_override_and_xdg(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(ready_pose_store.STORE_ENV, str(tmp_path / "custom.json"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    assert default_store_path() == tmp_path / "custom.json"
    monkeypatch.delenv(ready_pose_store.STORE_ENV)
    assert default_store_path() == tmp_path / "cfg" / "litearm-studio" / "ready-pose.json"


def test_store_round_trips_and_tolerates_missing_or_corrupt_files(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "nested" / "ready-pose.json"
    assert ReadyPoseStore(path).load() is None
    ReadyPoseStore(path).save(CUSTOM)
    assert ReadyPoseStore(path).load() == CUSTOM
    assert json.loads(path.read_text(encoding="utf-8")) == CUSTOM
    path.write_text("{ not json", encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.ready_pose_store"):
        assert ReadyPoseStore(path).load() is None
    assert path.read_text(encoding="utf-8") == "{ not json"


def test_store_reads_an_invalid_shape_as_missing_without_deleting_the_file(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "ready-pose.json"
    path.write_text(json.dumps({"version": 1, "custom": True, "joints": []}),
                    encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.ready_pose_store"):
        assert ReadyPoseStore(path).load() is None
    assert path.exists()


def test_validate_pose_normalizes_default_and_custom_records() -> None:
    assert validate_pose({"version": 1, "custom": False}) == DEFAULT
    assert validate_pose({**CUSTOM, "junk": 1}) == CUSTOM


def test_resolve_ready_pose_validates_against_count_and_limits() -> None:
    limits = [{"min": -1.0, "max": 1.0}] * 3
    assert validate_joints(CUSTOM["joints"], 3, limits) is None
    assert validate_joints([0.1, 0.2], 3, limits) == {
        "reason": "count", "expected": 3, "actual": 2}
    assert validate_joints([0.1, float("nan"), 0.3], 3, limits) == {
        "reason": "nonFinite", "joint": 2}
    assert validate_joints([0.1, 2.0, 0.3], 3, limits) == {
        "reason": "outOfLimits", "joint": 2, "value": 2.0, "min": -1.0, "max": 1.0}

    resolved = resolve_ready_pose(CUSTOM, 3, limits)
    assert resolved == {"joints": CUSTOM["joints"], "custom": True}
    # Out of limits or wrong joint count falls back to the fitted factory default.
    assert resolve_ready_pose({"custom": True, "joints": [0.1, 2.0, 0.3]}, 3, limits) == {
        "joints": list(DEFAULT_JOINTS[:3]), "custom": False}
    assert resolve_ready_pose(CUSTOM, 1, limits) == {
        "joints": [DEFAULT_JOINTS[0]], "custom": False}


@pytest.mark.parametrize("value", [
    None, [], "x",
    {"custom": False},
    {"version": 2, "custom": False},
    {"version": True, "custom": False},
    {"version": 1, "custom": 1},
    {"version": 1, "custom": True},
    {"version": 1, "custom": True, "joints": []},
    {"version": 1, "custom": True, "joints": "nope"},
    {"version": 1, "custom": True, "joints": [True]},
    {"version": 1, "custom": True, "joints": [float("nan")]},
    {"version": 1, "custom": True, "joints": [float("inf")]},
    {"version": 1, "custom": True, "joints": [10 ** 400]},
])
def test_validate_pose_rejects_malformed_records(value) -> None:
    with pytest.raises(ValueError):
        validate_pose(value)


@contextlib.contextmanager
def _client(store):
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"),
                     ready_pose=store)
    try:
        with TestClient(app) as client:
            yield client
    finally:
        session.close()


def test_api_put_then_get_round_trips_across_restarts(tmp_path: Path) -> None:
    path = tmp_path / "ready-pose.json"
    with _client(ReadyPoseStore(path)) as client:
        initial = client.get("/api/ready-pose")
        assert initial.status_code == 200
        assert initial.json() == {
            "ok": True, "pose": None, "resolved": None,
            "defaultJoints": list(DEFAULT_JOINTS),
        }
        assert initial.headers["cache-control"] == "no-store"
        saved = client.put("/api/ready-pose", json={"pose": CUSTOM})
        assert saved.status_code == 200
        assert saved.json() == {"ok": True, "pose": CUSTOM, "resolved": None}
        loaded = client.get("/api/ready-pose")
        assert loaded.json() == {
            "ok": True, "pose": CUSTOM, "resolved": None,
            "defaultJoints": list(DEFAULT_JOINTS),
        }
    with _client(ReadyPoseStore(path)) as other:
        response = other.get("/api/ready-pose")
    assert response.json()["pose"] == CUSTOM


def test_api_rejects_bad_json_shape_origin_and_oversized_body(tmp_path: Path) -> None:
    path = tmp_path / "ready-pose.json"
    with _client(ReadyPoseStore(path)) as client:
        bad_json = client.put("/api/ready-pose", content=b"{")
        assert bad_json.status_code == 400
        assert bad_json.json()["error"] == "bad-json"
        for payload in ([], {}, {"pose": None}, {"pose": {"version": 2, "custom": False}}):
            response = client.put("/api/ready-pose", json=payload)
            assert response.status_code == 400
            assert response.json()["error"] == "bad-request"
        headers = {"origin": "http://evil.example"}
        assert client.get("/api/ready-pose", headers=headers).status_code == 403
        assert client.put("/api/ready-pose", json={"pose": CUSTOM},
                          headers=headers).status_code == 403
        big = {"pose": CUSTOM, "pad": "x" * (MAX_BODY_BYTES + 100)}
        assert client.put("/api/ready-pose", json=big).status_code == 413
    assert not path.exists()
