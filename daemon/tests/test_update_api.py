"""`/api/update` 的传输层单测 —— 状态读取、手动检查的副作用与同源判据。

更新检查本身在 `test_updates.py` 里测; 这里只关心 HTTP 这一层: 状态怎么送给页面,
"检查一次"怎么投进去, 以及别的网页为什么不能投。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict

import pytest
from fastapi.testclient import TestClient

from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session

VERSION = "9.9.9-test"


class FakeUpdater:
    """只记录被调了几次, 不真的出网 —— 这组用例不该依赖发布源。"""

    def __init__(self, state: Dict[str, Any]) -> None:
        self._state = state
        self.started = 0
        self.stopped = 0
        self.checks = 0
        self.downloads = 0
        self.cancels = 0
        self.applies = 0
        self.last_on_exit = None
        self.refusals: list[tuple[str, str]] = []

    def state(self) -> Dict[str, Any]:
        return dict(self._state)

    def check_async(self) -> bool:
        self.checks += 1
        return True

    def download_async(self) -> bool:
        self.downloads += 1
        return self._state.get("status") != "disabled"

    def cancel_download(self) -> bool:
        self.cancels += 1
        return True

    def apply_async(self, *, on_exit=None, precondition=None) -> Dict[str, Any]:
        self.applies += 1
        self.last_on_exit = on_exit
        if precondition is not None:
            refusal = precondition()
            if refusal is not None:
                self.refuse_apply(*refusal)
                return {"ok": False, "error": refusal[0]}
        return {"ok": True, "error": None}

    def refuse_apply(self, reason: str, message: str) -> None:
        self.refusals.append((reason, message))

    def start(self) -> None:
        self.started += 1

    def stop(self) -> None:
        self.stopped += 1


def _state(**overrides) -> Dict[str, Any]:
    state = {
        "enabled": True,
        "reason": None,
        "current": "0.26.1",
        "distribution": "portable",
        "platform": "windows-amd64",
        "status": "available",
        "lastCheckedAt": "2026-12-09T08:00:00Z",
        "latest": {"version": "0.27.0", "notesUrl": "https://example.test/notes",
                   "size": 21897752, "kind": "exe", "required": False},
        "required": False,
        "error": None,
        "download": None,
        "install": None,
        "applyError": None,
        "targetWritable": True,
    }
    state.update(overrides)
    return state


class FakeGripper:
    """只回答更新安全快照要问的三件事; 不启动线程、不连设备。"""

    def __init__(self, *, enabled=True, holding=False, moving=False) -> None:
        self._enabled = enabled
        self._holding = holding
        self._moving = moving
        self.listeners: list[Any] = []

    def add_listener(self, callback) -> None:
        self.listeners.append(callback)

    def enabled(self) -> bool:
        return self._enabled

    def holding(self) -> bool:
        return self._holding

    def moving(self) -> bool:
        return self._moving

    def heartbeat(self) -> None:
        pass


def _app(updater=None, *, request_exit=None, gripper=None):
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"),
                     updater=updater, request_exit=request_exit, gripper=gripper)
    return session, app


def test_get_update_returns_the_daemon_state():
    updater = FakeUpdater(_state())
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            payload = client.get("/api/update").json()
    finally:
        session.close()

    assert payload["ok"] is True
    assert payload["status"] == "available"
    assert payload["latest"]["version"] == "0.27.0"
    assert payload["current"] == "0.26.1"


def test_the_lifespan_starts_and_stops_the_updater():
    """检查是后台线程; 启动与收尾都要经过 lifespan, 不能靠页面来触发/结束。"""
    updater = FakeUpdater(_state())
    session, app = _app(updater)
    try:
        with TestClient(app):
            assert updater.started == 1
        assert updater.stopped == 1
    finally:
        session.close()


def test_post_check_triggers_one_check():
    updater = FakeUpdater(_state(status="checking", latest=None))
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            payload = client.post("/api/update/check").json()
    finally:
        session.close()

    assert updater.checks == 1
    assert payload["ok"] is True
    assert payload["status"] == "checking"


def test_a_cross_origin_check_is_refused():
    """一次检查会出网; 别的网页不该能反复让本机发请求 (与 `/api/export` 同一判据)。"""
    updater = FakeUpdater(_state())
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            response = client.post(
                "/api/update/check",
                headers={"origin": "http://evil.example", "host": "127.0.0.1:8765"})
    finally:
        session.close()

    assert response.status_code == 403
    assert response.json()["error"] == "cross-origin"
    assert updater.checks == 0


def test_without_an_updater_the_state_is_disabled_but_still_answerable():
    """测试 / 嵌入形态没有注入更新器: 设置页仍要能显示"为什么没有检查"。"""
    session, app = _app(updater=None)
    try:
        with TestClient(app) as client:
            payload = client.get("/api/update").json()
            check = client.post("/api/update/check").json()
    finally:
        session.close()

    assert payload["ok"] is True
    assert payload["enabled"] is False
    assert payload["status"] == "disabled"
    assert payload["current"] == VERSION
    assert check["ok"] is True
    assert check["status"] == "disabled"


def test_get_update_includes_the_safety_snapshot():
    """页面在点"安装"之前就要看到臂/夹爪/固件的事实, 所以它们随状态一起下发。"""
    session, app = _app(FakeUpdater(_state()))
    try:
        with TestClient(app) as client:
            safety = client.get("/api/update").json()["safety"]
    finally:
        session.close()

    assert safety["motionInFlight"] is False
    assert safety["firmwareRunning"] is False
    assert safety["armEnabled"] is False
    assert safety["gripperHolding"] is False
    assert safety["gripperMoving"] is False
    assert safety["targetWritable"] is True


def test_post_download_starts_the_download():
    updater = FakeUpdater(_state())
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            response = client.post("/api/update/download")
    finally:
        session.close()

    assert response.status_code == 200
    assert updater.downloads == 1
    assert response.json()["ok"] is True


def test_post_cancel_asks_the_updater_to_cancel():
    updater = FakeUpdater(_state(status="downloading", latest=None,
                                 download={"received": 1, "total": 2, "percent": 50.0}))
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            response = client.post("/api/update/cancel")
    finally:
        session.close()

    assert response.status_code == 200
    assert updater.cancels == 1


def test_apply_refuses_while_a_motion_is_in_flight(monkeypatch):
    updater = FakeUpdater(_state(status="ready",
                                 install={"path": "/tmp/litearm.new"}))
    session, app = _app(updater)
    monkeypatch.setattr(session, "motion_in_flight", lambda: True)
    try:
        with TestClient(app) as client:
            response = client.post("/api/update/apply")
    finally:
        session.close()

    assert response.status_code == 409
    assert response.json()["error"] == "arm-busy"
    assert updater.applies == 0
    assert updater.refusals and updater.refusals[0][0] == "arm-busy"


def test_apply_refuses_while_a_firmware_upgrade_is_running(monkeypatch):
    updater = FakeUpdater(_state(status="ready",
                                 install={"path": "/tmp/litearm.new"}))
    session, app = _app(updater)
    monkeypatch.setattr(session, "firmware_running", lambda: True)
    try:
        with TestClient(app) as client:
            response = client.post("/api/update/apply")
    finally:
        session.close()

    assert response.status_code == 409
    assert response.json()["error"] == "firmware-busy"
    assert updater.applies == 0


def test_apply_needs_confirmation_when_the_arm_is_enabled(monkeypatch):
    updater = FakeUpdater(_state(status="ready",
                                 install={"path": "/tmp/litearm.new"}))
    session, app = _app(updater)
    monkeypatch.setattr(session, "arm_enabled", lambda: True)
    try:
        with TestClient(app) as client:
            refused = client.post("/api/update/apply")
            accepted = client.post("/api/update/apply", json={"confirm": True})
    finally:
        session.close()

    assert refused.status_code == 409
    assert refused.json()["error"] == "needs-confirmation"
    assert accepted.status_code == 202
    assert updater.applies == 1


def test_apply_rechecks_safety_after_reserving_the_install(monkeypatch):
    """快速检查放行后仍要占位再查一次 —— 挡的是"已排队、刚起飞"的运动。"""
    updater = FakeUpdater(_state(status="ready",
                                 install={"path": "/tmp/litearm.new"}))
    session, app = _app(updater)
    calls = {"count": 0}

    def motion_in_flight() -> bool:
        calls["count"] += 1
        return calls["count"] > 1       # 第一次 (快速检查) 没有在飞, 第二次有

    monkeypatch.setattr(session, "motion_in_flight", motion_in_flight)
    try:
        with TestClient(app) as client:
            response = client.post("/api/update/apply")
    finally:
        session.close()

    assert response.status_code == 409
    assert response.json()["error"] == "arm-busy"
    assert updater.applies == 1         # 请求确实进了 apply_async 的占位与复检
    assert updater.refusals[-1][0] == "arm-busy"


def test_apply_needs_confirmation_while_the_gripper_is_moving():
    """夹爪 open/close/move 在飞时, 重启同样会切断动作 —— 走确认闸门。"""
    updater = FakeUpdater(_state(status="ready",
                                 install={"path": "/tmp/litearm.new"}))
    session, app = _app(updater, gripper=FakeGripper(moving=True))
    try:
        with TestClient(app) as client:
            refused = client.post("/api/update/apply")
            accepted = client.post("/api/update/apply", json={"confirm": True})
    finally:
        session.close()

    assert refused.status_code == 409
    assert refused.json()["error"] == "needs-confirmation"
    assert refused.json()["safety"]["gripperMoving"] is True
    assert accepted.status_code == 202
    assert updater.applies == 1


def test_apply_passes_an_exit_callback_to_the_updater():
    updater = FakeUpdater(_state(status="ready",
                                 install={"path": "/tmp/litearm.new"}))
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            response = client.post("/api/update/apply")
    finally:
        session.close()

    assert response.status_code == 202
    assert callable(updater.last_on_exit)


def _ws_command(client, method: str) -> Dict[str, Any]:
    with client.websocket_connect("/ws") as ws:
        ws.send_json({"t": "cmd", "id": 1, "m": method, "p": {}})
        for _ in range(20):
            frame = ws.receive_json()
            if frame.get("t") == "res":
                return frame
    raise AssertionError("没有等到 res 帧")


def test_required_update_blocks_motion_but_not_safe_commands():
    """`minimumVersion` 生效时，升能量/运动必须先更新；急停/失能不能被挡住。"""
    updater = FakeUpdater(_state(
        status="available", required=True,
        latest={"version": "0.28.0", "notesUrl": None, "size": 1,
                "kind": "exe", "required": True}))
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            move = _ws_command(client, "movej")
            stop = _ws_command(client, "estop")
    finally:
        session.close()

    assert move["ok"] is False
    assert move["err"]["kind"] == "UpdateRequiredError"
    assert move["err"]["method"] == "movej"
    assert stop["err"]["kind"] != "UpdateRequiredError"


def test_applying_blocks_motion_and_writes_but_not_safe_commands():
    """安装已提交后, 运动与会被重启掐断的写命令必须被拒; 急停/失能仍可达。

    `.deb` 的 `pkexec apt-get` 可能开着几分钟; 这期间如果放行 `movej`, 安装完成
    关窗重启时就会把在飞的运动切断。`firmware_upgrade` 更糟: DFU 擦写中途重启会
    把控制器留在 bootloader 里。
    """
    updater = FakeUpdater(_state(status="applying",
                                 install={"path": "/tmp/litearm.new"}))
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            move = _ws_command(client, "movej")
            flash = _ws_command(client, "firmware_upgrade")
            payload = _ws_command(client, "set_payload")
            read = _ws_command(client, "get_tcp")
            stop = _ws_command(client, "estop")
            disable = _ws_command(client, "disable")
    finally:
        session.close()

    assert move["ok"] is False
    assert move["err"]["kind"] == "UpdateInProgressError"
    assert move["err"]["method"] == "movej"
    assert flash["ok"] is False
    assert flash["err"]["kind"] == "UpdateInProgressError"
    # 待重启的臂上改控制参数同样要挡 (可能会让仍使能的臂动起来)。
    assert payload["ok"] is False
    assert payload["err"]["kind"] == "UpdateInProgressError"
    # 只读与安全动作不受影响 (未连接时会走各自的错误, 但不是"更新中")。
    assert read["err"]["kind"] != "UpdateInProgressError"
    assert stop["err"]["kind"] != "UpdateInProgressError"
    assert disable["err"]["kind"] != "UpdateInProgressError"


def test_a_cross_origin_apply_is_refused():
    updater = FakeUpdater(_state(status="ready",
                                 install={"path": "/tmp/litearm.new"}))
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            response = client.post(
                "/api/update/apply",
                headers={"origin": "http://evil.example", "host": "127.0.0.1:8765"})
    finally:
        session.close()

    assert response.status_code == 403
    assert updater.applies == 0
