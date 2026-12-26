"""同构主从遥操 (#294): 参考实现 vendored 完整性 + daemon 受管子进程 fake 端到端。"""
from __future__ import annotations

import json
import socket
import time
from pathlib import Path
from typing import Any, Optional

from fastapi.testclient import TestClient

from litearm_studio_daemon import obs
from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session
from litearm_studio_daemon.teleop.ref import arm_worker as arm_worker_mod
from litearm_studio_daemon.teleop.ref import safety, servo, wire


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class _FrameReader:
    def __init__(self, ws) -> None:
        self.ws = ws
        self.pending: list[dict] = []

    def until(self, tag: str, pred=None, timeout: float = 20.0) -> dict:
        deadline = time.monotonic() + timeout
        for i, frame in enumerate(list(self.pending)):
            if frame.get("t") == tag and (pred is None or pred(frame)):
                return self.pending.pop(i)
        while time.monotonic() < deadline:
            frame = self.ws.receive_json()
            if frame.get("t") == tag and (pred is None or pred(frame)):
                return frame
            self.pending.append(frame)
            if len(self.pending) > 2000:
                del self.pending[:500]
        raise AssertionError(f"没有等到 {tag} 帧")

    def until_tag(self, tag: str, pred=None, timeout: float = 20.0) -> dict:
        return self.until(tag, pred=pred, timeout=timeout)


def _make_app(tmp_path: Path):
    obs.configure(log_dir=tmp_path / "logs", version="test", level="INFO")
    session = Session(fake=True, reconnect=False, poll_period=0.05,
                      state_push_interval=0.05)
    app = create_app(session, repo_dist=Path("/nonexistent-ui"),
                     teleop_arm_port=free_port(),
                     teleop_gripper_port=free_port())
    return app, session


def test_wire_codec_and_safety_layer_are_vendored_intact() -> None:
    q = [0.1 * i for i in range(wire.N_JOINTS)]
    dq = [-0.01 * i for i in range(wire.N_JOINTS)]
    frame = wire.encode_teleop(q, dq, 12.5)
    assert len(frame) == wire.TELEOP_FRAME_BYTES == 120
    decoded = wire.decode_teleop(frame)
    assert decoded["q"] == q and decoded["dq"] == dq and decoded["timestamp"] == 12.5
    assert wire.teleop_topic("armA") == "litearm/v4/armA/teleop"

    limits = safety.Limits(lo=(-1.0,) * 7, hi=(1.0,) * 7)
    clamped, saturated = safety.clamp_to_limits([2.0] + [0.0] * 6, limits)
    assert clamped[0] == 1.0 and saturated[0] is True and saturated[1] is False
    # slew_target 限制每拍最大位移：一步不可能从 0 跳到 1。
    q_cmd, dq_cmd = [0.0] * 7, [0.0] * 7
    q_cmd, dq_cmd = safety.slew_target(
        [1.0] * 7, q_cmd, dq_cmd, [1.0] * 7, [2.0] * 7, 0.01)
    assert all(0.0 < v <= 0.02 for v in q_cmd)


def test_handshake_carries_teleop_state(tmp_path: Path) -> None:
    app, session = _make_app(tmp_path)
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _FrameReader(ws)
                first = reader.until("teleop_state")
        assert first["arm"]["active"] is False
        assert first["gripper"]["active"] is False
        assert first["fake"] is True
    finally:
        session.close()


def test_fake_loopback_arm_and_gripper_session_round_trip_and_takeover(
        tmp_path: Path) -> None:
    app, session = _make_app(tmp_path)
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _FrameReader(ws)
                # 手动控制先占着假臂 (页面加载自动连接的等价物)。
                ws.send_json({"t": "connect", "id": 1})
                res = reader.until("res", lambda f: f.get("id") == 1)
                assert res["ok"] is True
                deadline = time.monotonic() + 5.0
                while not session.connected and time.monotonic() < deadline:
                    time.sleep(0.01)
                assert session.connected
                reader.until("ownership", lambda f: any(
                    d["kind"] == "arm" and d["owner"] == "manual"
                    for d in f["devices"]))

                # 未接管直接开始被拒并告诉当前持有者。
                ws.send_json({"t": "cmd", "id": 2, "m": "teleop.start_arm",
                              "p": {"confirm": True}})
                res = reader.until("res", lambda f: f.get("id") == 2)
                assert res["ok"] is False
                assert res["err"]["kind"] == "OwnershipConflict"
                assert res["err"]["holder"]["owner"] == "manual"

                # 接管只做所有权交棒：手动失能断开、租约归 teleop，但不启动 worker。
                ws.send_json({"t": "cmd", "id": 3, "m": "teleop.takeover_arm", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 3)
                assert res["ok"] is True, res
                assert session.connected is False
                assert app.state.daemon.teleop.arm_running() is False
                reader.until("ownership", lambda f: any(
                    d["kind"] == "arm" and d["owner"] == "teleop"
                    for d in f["devices"]))

                # 「已接管、未启动」时停止只释放租约。
                ws.send_json({"t": "cmd", "id": 4, "m": "teleop.stop_arm", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 4)
                assert res["ok"] is True, res
                reader.until("ownership", lambda f: all(
                    d["owner"] is None for d in f["devices"]))

                # 再次接管后直接开始（不再带 takeover），启动主从两个 fake worker。
                ws.send_json({"t": "cmd", "id": 5, "m": "teleop.takeover_arm", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 5)
                assert res["ok"] is True, res
                ws.send_json({"t": "cmd", "id": 6, "m": "teleop.start_arm",
                              "p": {"confirm": True, "peer": "127.0.0.1"}})
                res = reader.until("res", lambda f: f.get("id") == 6, timeout=40.0)
                assert res["ok"] is True, res
                assert session.connected is False
                reader.until("ownership", lambda f: any(
                    d["kind"] == "arm" and d["owner"] == "teleop"
                    for d in f["devices"]))

                # 观察到主臂在发帧、从臂在收帧。
                state = reader.until("teleop_state", lambda f: (
                    f["arm"]["master"] is not None
                    and f["arm"]["slave"] is not None
                    and (f["arm"]["master"].get("frames_sent") or 0) > 3
                    and (f["arm"]["slave"].get("frames_received") or 0) > 3
                    and (f["arm"]["master"].get("link_hz") or 0) > 0
                ), timeout=30.0)
                assert state["arm"]["master"]["connected"] is True

                # 夹爪链路独立启停 (fake CAN)。
                ws.send_json({"t": "cmd", "id": 7, "m": "teleop.start_gripper",
                              "p": {"peer": "127.0.0.1"}})
                res = reader.until("res", lambda f: f.get("id") == 7, timeout=30.0)
                assert res["ok"] is True, res
                state = reader.until("teleop_state", lambda f: (
                    f["gripper"]["master"] is not None
                    and f["gripper"]["slave"] is not None
                    and f["gripper"]["master"].get("teleop_active") is True
                    and f["gripper"]["slave"].get("teleop_active") is True
                ), timeout=20.0)
                assert state["gripper"]["master"]["connected"] is True

                ws.send_json({"t": "cmd", "id": 8, "m": "teleop.stop_gripper", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 8)
                assert res["ok"] is True, res
                ws.send_json({"t": "cmd", "id": 9, "m": "teleop.stop_arm", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 9, timeout=40.0)
                assert res["ok"] is True, res
                reader.until("ownership", lambda f: all(
                    d["owner"] is None for d in f["devices"]), timeout=10.0)

                # 日志事件落到 daemon 的结构化日志流 (JSONL 同一条路)。
                rec = reader.until("log", lambda f: (
                    (f.get("record") or {}).get("event") in
                    ("teleop.started", "teleop.stopped")), timeout=10.0)
                assert rec["record"]["kind"] == "teleop"
    finally:
        session.close()


def test_teleop_start_arm_requires_confirm(tmp_path: Path) -> None:
    app, session = _make_app(tmp_path)
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _FrameReader(ws)
                ws.send_json({"t": "cmd", "id": 1, "m": "teleop.start_arm",
                              "p": {"leaderPort": "/dev/ttyACM0"}})
                res = reader.until("res", lambda f: f.get("id") == 1)
                assert res["ok"] is False
                assert "确认" in res["err"]["msg"]
    finally:
        session.close()


def test_teleop_estop_stops_arm_and_gripper_and_releases_devices(
        tmp_path: Path) -> None:
    app, session = _make_app(tmp_path)
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _FrameReader(ws)
                ws.send_json({"t": "cmd", "id": 1, "m": "teleop.start_arm",
                              "p": {"confirm": True, "peer": "127.0.0.1"}})
                res = reader.until("res", lambda f: f.get("id") == 1, timeout=40.0)
                assert res["ok"] is True, res
                ws.send_json({"t": "cmd", "id": 2, "m": "teleop.start_gripper",
                              "p": {"peer": "127.0.0.1"}})
                res = reader.until("res", lambda f: f.get("id") == 2, timeout=30.0)
                assert res["ok"] is True, res
                # 丢弃启动阶段缓冲的旧帧，免得匹配到握手里的 inactive 状态。
                reader.pending.clear()

                ws.send_json({"t": "cmd", "id": 3, "m": "teleop.estop", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 3, timeout=30.0)
                assert res["ok"] is True, res
                assert res["v"] == {"ok": True}
                state = reader.until("teleop_state", lambda f: (
                    f["arm"]["active"] is False
                    and f["gripper"]["active"] is False))
                assert state["arm"]["master"] is None and state["arm"]["slave"] is None
                assert state["gripper"]["master"] is None
                released = reader.until("ownership", lambda f: (
                    bool(f["devices"])
                    and all(d["owner"] is None for d in f["devices"])))
                assert {d["kind"] for d in released["devices"]} == {"arm", "gripper"}
                rec = reader.until("log", lambda f: (
                    (f.get("record") or {}).get("event") == "teleop.estop"))
                assert rec["record"]["kind"] == "teleop"
    finally:
        session.close()


def test_global_estop_stops_gripper_only_teleop(tmp_path: Path) -> None:
    app, session = _make_app(tmp_path)
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _FrameReader(ws)
                ws.send_json({"t": "cmd", "id": 1, "m": "teleop.start_gripper",
                              "p": {"peer": "127.0.0.1"}})
                res = reader.until("res", lambda f: f.get("id") == 1, timeout=30.0)
                assert res["ok"] is True, res
                reader.pending.clear()

                ws.send_json({"t": "cmd", "id": 2, "m": "estop", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 2, timeout=30.0)
                assert res["ok"] is True, res
                assert res["v"]["ok"] is True
                state = reader.until("teleop_state", lambda f: (
                    f["gripper"]["active"] is False
                    and f["gripper"]["master"] is None))
                assert state["arm"]["active"] is False
                released = reader.until("ownership", lambda f: (
                    bool(f["devices"])
                    and all(d["owner"] is None for d in f["devices"])))
                assert any(d["kind"] == "gripper" for d in released["devices"])
    finally:
        session.close()


def test_global_estop_stops_manual_arm_and_gripper_teleop(tmp_path: Path) -> None:
    app, session = _make_app(tmp_path)
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _FrameReader(ws)
                ws.send_json({"t": "connect", "id": 1})
                res = reader.until("res", lambda f: f.get("id") == 1)
                assert res["ok"] is True, res
                deadline = time.monotonic() + 5.0
                while not session.connected and time.monotonic() < deadline:
                    time.sleep(0.01)
                assert session.connected

                ws.send_json({"t": "cmd", "id": 2, "m": "teleop.start_gripper",
                              "p": {"peer": "127.0.0.1"}})
                res = reader.until("res", lambda f: f.get("id") == 2, timeout=30.0)
                assert res["ok"] is True, res

                calls: list[str] = []
                orig_execute = session.execute

                def spy_execute(m, p=None, *, on_event=None, trace=None):
                    calls.append(m)
                    return orig_execute(m, p, on_event=on_event, trace=trace)

                session.execute = spy_execute  # type: ignore[method-assign]
                reader.pending.clear()

                ws.send_json({"t": "cmd", "id": 3, "m": "estop", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 3, timeout=30.0)
                assert res["ok"] is True, res
                assert "estop" in calls
                state = reader.until("teleop_state", lambda f: (
                    f["gripper"]["active"] is False
                    and f["gripper"]["master"] is None))
                assert state["arm"]["active"] is False
                ownership = reader.until("ownership", lambda f: (
                    any(d["kind"] == "gripper" for d in f["devices"])
                    and all(d["owner"] is None
                            for d in f["devices"] if d["kind"] == "gripper")))
                assert any(d["kind"] == "arm" and d["owner"] == "manual"
                           for d in ownership["devices"])
    finally:
        session.close()


def test_arm_worker_estop_latch_skips_hold_until_restarted(monkeypatch) -> None:
    holds: list[object] = []
    monkeypatch.setattr(servo, "hold_at_current", lambda arm: holds.append(arm))
    params = arm_worker_mod.TeleopParams(role=arm_worker_mod.ROLE_MASTER)

    class _Arm:
        def __init__(self) -> None:
            self.estopped = False
            self.closed = False

        def emergency_stop(self) -> None:
            self.estopped = True

        def close(self) -> None:
            self.closed = True

    worker = arm_worker_mod.ArmWorker(on_log=lambda _msg: None)
    # 未连接时急停也要锁存（随后连接完成也不能在收尾发 movej）。
    worker.emergency_stop()
    assert worker._estop_latched is True

    arm = _Arm()
    worker._arm = arm
    worker._teleop_want = True
    worker.emergency_stop()
    assert worker._estop_latched is True
    assert worker._teleop_want is False
    deadline = time.monotonic() + 1.0
    while worker.emergency_outcome() is None and time.monotonic() < deadline:
        time.sleep(0.005)
    assert worker.emergency_outcome() == (True, "")

    worker._params = params
    worker._run_master = lambda p: None  # type: ignore[method-assign]
    worker._run_teleop()
    worker._teardown()
    assert holds == []
    assert arm.closed is True

    # 显式重新启动遥操（worker 仍活着）⇒ 解锁存，收尾恢复持位。
    worker._arm = arm
    worker.set_teleop(True, params)
    worker._drain(0.0)
    assert worker._estop_latched is False
    worker._run_teleop()
    assert holds == [arm]

    # 急停后固件拒掉在途 joint_follow 的异常不应记成“遥操异常退出”。
    logs: list[str] = []
    worker2 = arm_worker_mod.ArmWorker(on_log=logs.append)
    worker2._arm = _Arm()
    worker2._params = params

    def _reject(_p) -> None:
        raise RuntimeError("ERR[0x08,0x03]")

    worker2._run_master = _reject  # type: ignore[method-assign]
    worker2.emergency_stop()
    worker2._run_teleop()
    assert not any("遥操异常退出" in text for text in logs)
    assert holds == [arm]


def test_servo_guards_skip_hold_and_align_movej_after_estop() -> None:
    class _State:
        q = [0.0] * wire.N_JOINTS
        dq = [0.0] * wire.N_JOINTS

    class _Result:
        value = _State()

    class _Arm:
        move_timeout = 30.0

        def __init__(self) -> None:
            self.movej_calls = 0
            self.follow_calls = 0
            self.estop = {"on": False}

        def get_state(self, refresh: bool = False):
            return _Result()

        def movej(self, q, speed: float = 0.3) -> None:
            self.movej_calls += 1

        def joint_follow(self, q, dq, kp, kd) -> None:
            self.follow_calls += 1
            if self.follow_calls == 2:
                self.estop["on"] = True
                raise RuntimeError("ERR[0x08,0x03]")

    arm = _Arm()
    limits = safety.Limits(lo=(-1.0,) * wire.N_JOINTS, hi=(1.0,) * wire.N_JOINTS)
    frame = wire.encode_teleop([0.0] * wire.N_JOINTS, [0.0] * wire.N_JOINTS, 0.0)
    arm.estop["on"] = True
    assert servo.align_to_master(
        arm, lambda: (frame, 0.0), limits,
        is_estopped=lambda: arm.estop["on"]) is None
    assert arm.movej_calls == 0

    arm.estop["on"] = False
    assert servo.follow(
        arm, lambda: None, engage_sec=0.0, hz=1000.0,
        is_estopped=lambda: arm.estop["on"]) is False
    assert arm.follow_calls == 2
    assert arm.movej_calls == 0
