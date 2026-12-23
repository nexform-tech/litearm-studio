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
from litearm_studio_daemon.teleop.ref import safety, wire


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

                # 显式 takeover：手动失能断开后启动主从两个 fake worker。
                ws.send_json({"t": "cmd", "id": 3, "m": "teleop.start_arm",
                              "p": {"confirm": True, "takeover": True,
                                    "peer": "127.0.0.1"}})
                res = reader.until("res", lambda f: f.get("id") == 3, timeout=40.0)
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
                ws.send_json({"t": "cmd", "id": 4, "m": "teleop.start_gripper",
                              "p": {"peer": "127.0.0.1"}})
                res = reader.until("res", lambda f: f.get("id") == 4, timeout=30.0)
                assert res["ok"] is True, res
                state = reader.until("teleop_state", lambda f: (
                    f["gripper"]["master"] is not None
                    and f["gripper"]["slave"] is not None
                    and f["gripper"]["master"].get("teleop_active") is True
                    and f["gripper"]["slave"].get("teleop_active") is True
                ), timeout=20.0)
                assert state["gripper"]["master"]["connected"] is True

                ws.send_json({"t": "cmd", "id": 5, "m": "teleop.stop_gripper", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 5)
                assert res["ok"] is True, res
                ws.send_json({"t": "cmd", "id": 6, "m": "teleop.stop_arm", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 6, timeout=40.0)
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
