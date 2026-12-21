"""端到端: 轨迹回放的夹爪事件走真实 `GripperSession(fake=True)` 控制环。

单测里大部分夹爪行为用脚本替身覆盖; 这一条验证与真实会话的接线:
`applied_commands` / `frame_seq` 的确认、`gripper.grasp` 到 `HOLD_FORCE`、
`release` 映射到 `gripper.open` 并等待张开完成。
"""
from __future__ import annotations

import time
from types import SimpleNamespace

import pytest

from litearm_studio_daemon.gripper.config import ChannelStore
from litearm_studio_daemon.gripper.session import GripperSession
from litearm_studio_daemon.session import Session


def _wait_for(predicate, timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


@pytest.fixture
def gripper_session(tmp_path, measured_home):
    del measured_home
    session = GripperSession(fake=True, store=ChannelStore(tmp_path / "gripper.json"))
    try:
        session.execute("gripper.connect", {})
        assert _wait_for(session.connected)
        session.execute("gripper.set_motion", {"speedMmS": 150.0})
        session.execute("gripper.enable", {})
        assert _wait_for(
            lambda: (st := session.state()) is not None
            and st["enabled"] and st["gate"] == "READY",
            timeout=10.0,
        ), session.state()
        yield session
    finally:
        session.close()


def test_replay_grasp_and_release_through_gripper_session(gripper_session) -> None:
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05,
                reconnect=False)
    assert s.connect() is True
    assert _wait_for(lambda: s.connected)
    assert _wait_for(lambda: s._poll_thread is not None)
    s._stop_polling()
    with s._lock:
        s._state = SimpleNamespace(q=[0.0] * 7, enabled=True, faulted=False,
                                   fault_detail="", cart_busy=False)
    s.set_gripper(gripper_session)
    events: list[dict] = []
    s.add_listener(events.append)
    try:
        result = s.execute("trajectory_replay", {
            "samples": [
                {"t": 0.0, "q": [0.0] * 7, "dq": [0.0] * 7},
                {"t": 0.05, "q": [0.05] * 7, "dq": [0.0] * 7},
                {"t": 0.10, "q": [0.10] * 7, "dq": [0.0] * 7},
            ],
            "events": [
                {"sampleIndex": 1, "action": "grasp", "forceN": 15},
                {"sampleIndex": 2, "action": "release"},
            ],
        })
        assert result["interrupted"] is False
        progress = [e for e in events
                    if e.get("t") == "trajectory_progress"
                    and e.get("phase") == "gripper"]
        assert [p.get("eventAction") for p in progress] == ["grasp", "release"]
        assert progress[0].get("eventForceN") == 15.0
        state = gripper_session.state()
        assert state is not None
        assert state["enabled"] is True
        assert state["grasped"] is False
        assert state["state"] in ("holding", "ready")
        assert s.motion_in_flight() is False
    finally:
        s.set_gripper(None)
        s.close()
