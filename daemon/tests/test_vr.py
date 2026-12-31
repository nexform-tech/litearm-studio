"""VR 通道：订快照、发动作、交棒。

两层各测各的：
* `VrSession` 对**真的** zenoh 端点（一个假桥 peer）—— 那条路是新的依赖，必须真跑；
* server 那层用替身，只钉住**帧的形状与判据**（`vr_conn` 进握手、`ok` 取自桥的回执）。
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import threading
import time
from pathlib import Path
from typing import Any, Optional
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from litearm_studio_daemon import ownership, server
from litearm_studio_daemon.errors import (OwnershipConflict, VrBridgeUnreachableError,
                                         VrReleaseBlockedError)
from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session
from litearm_studio_daemon.vr import VrSession

# ── 工具 ────────────────────────────────────────────────────────────────────


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_until(predicate, timeout: float = 10.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


class FakeBridge:
    """假桥：一条 zenoh **peer**，两条臂的快照口 + 一个动作应答口。

    与现场同形（桥就是 peer，本会话是 client 连它的监听端点），只是把内容换成
    测试想推什么就推什么。
    """

    def __init__(self) -> None:
        import zenoh

        self.port = free_port()
        config = zenoh.Config()
        config.insert_json5("mode", '"peer"')
        config.insert_json5("listen/endpoints",
                            json.dumps([f"tcp/127.0.0.1:{self.port}"]))
        config.insert_json5("scouting/multicast/enabled", "false")
        config.insert_json5("scouting/gossip/enabled", "false")
        self.session = zenoh.open(config)
        #: 收动作的应答内容（默认照桥的成功回执形状）
        self.reply: dict = {"ok": True, "code": "estop_sent", "result": {}}
        self.actions: list[dict] = []
        self.action_topics: list[str] = []
        for arm in ("armA", "armB"):
            self.session.declare_queryable(
                f"litearm/v4/{arm}/vr_rpc",
                lambda query, aid=arm: self._on_query(query, aid))
        self.pubs = {
            arm: self.session.declare_publisher(f"litearm/v4/{arm}/vr_status")
            for arm in ("armA", "armB")
        }

    @property
    def endpoint(self) -> str:
        return f"tcp/127.0.0.1:{self.port}"

    def _on_query(self, query: Any, arm: str = "armA") -> None:
        self.action_topics.append(arm)
        self.actions.append(json.loads(bytes(query.payload)))
        query.reply(query.key_expr, json.dumps(self.reply).encode("utf-8"))

    def push(self, arm: str, snapshot: dict) -> None:
        self.pubs[arm].put(json.dumps(snapshot).encode("utf-8"))

    def put(self, key: str, payload: dict) -> None:
        """往任意话题发一份（真机状态那两条用得上）。"""
        self.session.put(key, json.dumps(payload).encode("utf-8"))

    def close(self) -> None:
        self.session.close()


@pytest.fixture()
def bridge():
    fake = FakeBridge()
    yield fake
    fake.close()


# ── VrSession：对真的 zenoh 端点 ────────────────────────────────────────────


def test_two_arms_arrive_on_one_wildcard_subscription(bridge: FakeBridge) -> None:
    """一条订阅吃下两条臂的流，各份快照按自带 `arm_id` 分流。"""
    vr = VrSession(endpoint=bridge.endpoint)
    frames: list[dict] = []
    vr.add_listener(frames.append)
    vr.start()
    try:
        # 会话开起来是 waiting（连上了没人推快照）；"在线"要等第一份快照到
        assert wait_until(lambda: vr.status == "waiting"), vr.conn_info()
        bridge.push("armA", {"arm_id": "armA", "arm": {"q": [0.0] * 7}})
        bridge.push("armB", {"arm_id": "armB", "arm": {"q": [1.0] * 7}})
        assert wait_until(lambda: vr.status == "connected"), vr.conn_info()
        assert wait_until(lambda: sorted(vr.snapshots()) == ["armA", "armB"])
        # 快照原样保存：前端那套映射认的就是桥的形状，这里一个字都不改
        assert vr.state("armB") == {"arm_id": "armB", "arm": {"q": [1.0] * 7}}
        assert wait_until(lambda: any(
            f.get("t") == "vr_state" and f.get("arm") == "armB" for f in frames))
        states = [f for f in frames if f.get("t") == "vr_state"]
        assert states[0]["state"]["arm_id"] in ("armA", "armB")
        assert vr.conn_info()["arms"] == ["armA", "armB"]
    finally:
        vr.close()


def test_arm_b_joining_after_connect_reaches_the_console_without_restart(
        bridge: FakeBridge) -> None:
    """桥重启后 armB 才开始发布：快照与 `vr_conn` 都要跟上来，不需要重连。"""
    vr = VrSession(endpoint=bridge.endpoint)
    frames: list[dict] = []
    vr.add_listener(frames.append)
    vr.start()
    try:
        assert wait_until(lambda: vr.status == "waiting"), vr.conn_info()
        bridge.push("armA", {"arm_id": "armA"})
        assert wait_until(lambda: vr.status == "connected"), vr.conn_info()
        assert wait_until(lambda: any(
            f.get("t") == "vr_state" and f.get("arm") == "armA" for f in frames))

        bridge.push("armB", {"arm_id": "armB"})
        assert wait_until(lambda: sorted(vr.snapshots()) == ["armA", "armB"])
        assert wait_until(lambda: any(
            f.get("t") == "vr_state" and f.get("arm") == "armB" for f in frames))
        assert wait_until(lambda: any(
            f.get("t") == "vr_conn" and f.get("arms") == ["armA", "armB"]
            for f in frames))
    finally:
        vr.close()


def test_dual_arm_snapshots_route_actions_to_the_primary_arm(
        bridge: FakeBridge) -> None:
    """整机动作发给 armA 的 RPC：桥在任一条臂的 queryable 上都作用到整机，
    参数（如两条臂的臂清单）原样透传。"""
    vr = VrSession(endpoint=bridge.endpoint)
    vr.start()
    try:
        assert wait_until(lambda: vr.status == "waiting"), vr.conn_info()
        bridge.push("armB", {"arm_id": "armB"})
        bridge.push("armA", {"arm_id": "armA"})
        assert wait_until(lambda: sorted(vr.snapshots()) == ["armA", "armB"])
        vr.execute("vr.set_arm_devices", {
            "devices": {"armA": "/dev/ttyUSB0", "armB": "/dev/ttyUSB1"},
        })
        vr.execute("vr.estop")
        assert bridge.action_topics == ["armA", "armA"]
        assert bridge.actions == [
            {"action": "arms.set",
             "devices": {"armA": "/dev/ttyUSB0", "armB": "/dev/ttyUSB1"}},
            {"action": "estop"},
        ]
    finally:
        vr.close()


def test_action_goes_out_as_a_query_and_returns_the_bridge_receipt(
        bridge: FakeBridge) -> None:
    bridge.reply = {"ok": False, "code": "estop_sent_failed",
                    "error": {"type": "UpstreamRefused", "message": "跟随服务不可达或拒绝"}}
    vr = VrSession(endpoint=bridge.endpoint)
    vr.start()
    try:
        assert wait_until(lambda: vr.status == "waiting"), vr.conn_info()
        bridge.push("armA", {"arm_id": "armA"})   # 有快照才知道动作发给谁
        assert wait_until(lambda: vr.status == "connected"), vr.conn_info()
        receipt = vr.execute("vr.estop")
        # 桥说没停成，这边就照原样回 "没停成" —— 不替它翻译成"发送成功"
        assert receipt["ok"] is False
        assert receipt["error"]["message"] == "跟随服务不可达或拒绝"
        assert bridge.actions == [{"action": "estop"}]
    finally:
        vr.close()


def test_arm_manifest_actions_pass_params_through(bridge: FakeBridge) -> None:
    """臂清单两条命令：名字映射到桥的动作名，参数**原样**进请求体。

    判据（同名口、正在跑、自定义命令）全在桥那边一处 —— 这边不替它解释、也不预判，
    否则两边各有一套规则，迟早出现"界面放行、桥拒绝"的怪状。
    """
    bridge.reply = {"ok": True, "code": "arms_set", "result": {"applied": ["armA"]}}
    vr = VrSession(endpoint=bridge.endpoint)
    vr.start()
    try:
        assert wait_until(lambda: vr.status == "waiting"), vr.conn_info()
        bridge.push("armA", {"arm_id": "armA"})   # 有快照才知道动作发给谁
        assert wait_until(lambda: vr.status == "connected"), vr.conn_info()
        vr.execute("vr.list_ports")
        receipt = vr.execute("vr.set_arm_devices",
                             {"devices": {"armA": "/dev/serial/by-id/usb-A2"}})
        assert receipt["code"] == "arms_set"
        assert bridge.actions == [
            {"action": "ports.list"},
            {"action": "arms.set", "devices": {"armA": "/dev/serial/by-id/usb-A2"}},
        ]
    finally:
        vr.close()


def test_bridge_offline_is_reported_and_actions_refuse() -> None:
    """桥不在：状态如实报 error（几秒内，不干等），动作直接拒。"""
    vr = VrSession(endpoint=f"tcp/127.0.0.1:{free_port()}")
    vr.start()
    try:
        assert wait_until(lambda: vr.status == "error"), vr.conn_info()
        assert vr.conn_info()["error"]
        with pytest.raises(VrBridgeUnreachableError):
            vr.execute("vr.estop")
    finally:
        started = time.monotonic()
        vr.close()
        # 收尾不能挂：`zenoh.open` 那次连接必须有超时（见 session 模块的常量注释）
        assert time.monotonic() - started < 3.0


def test_unknown_vr_command_is_rejected() -> None:
    vr = VrSession(endpoint="tcp/127.0.0.1:1")
    with pytest.raises(Exception) as exc:
        vr.execute("vr.teleport")
    assert "vr.teleport" in str(exc.value)


# ── server 那层：帧的形状与判据 ─────────────────────────────────────────────


class StubVr:
    """替身：只记调用、只回预设载荷（真 zenoh 那条路在上面的用例里测）。"""

    #: 与真 `VrSession` 同名的连接态 —— `Daemon._vr_holds_arm` 会看它一眼：
    #: 桥不可达（快照过期）时只信本进程记的那份动作，免得一条陈旧快照把「连接」锁死。
    status = "waiting"

    def __init__(self, *, receipt: Any = None, error: Optional[Exception] = None) -> None:
        self.receipt = {"ok": True, "code": "estop_sent", "result": {}} if receipt is None else receipt
        self.error = error
        self.calls: list[tuple[str, dict]] = []
        self.listeners: list[Any] = []
        self.snapshot_map: dict = {}

    def add_listener(self, cb: Any) -> None:
        self.listeners.append(cb)

    def conn_info(self) -> dict:
        return {"status": self.status, "endpoint": "tcp/127.0.0.1:7447",
                "arms": [], "lastStateAgeMs": None, "error": None}

    def snapshots(self) -> dict:
        return dict(self.snapshot_map)

    def execute(self, method: str, params: Optional[dict] = None) -> Any:
        self.calls.append((method, params or {}))
        if self.error is not None:
            raise self.error
        return self.receipt


class BlockingVr(StubVr):
    """在指定动作上暂停，用来验证开始遥操与释放串口的互斥顺序。"""

    def __init__(self, method: str) -> None:
        super().__init__()
        self.blocked_method = method
        self.entered = threading.Event()
        self.proceed = threading.Event()
        self.receipt = {"ok": True, "code": "ok", "result": {}}

    def execute(self, method: str, params: Optional[dict] = None) -> Any:
        if method == self.blocked_method:
            self.calls.append((method, params or {}))
            self.entered.set()
            assert self.proceed.wait(5.0), f"{method} 未被放行"
            return self.receipt
        return super().execute(method, params)


def make_app(vr: Any = None):
    session = Session(port_finder=lambda: None)
    return create_app(session, vr=vr), session


def drain_handshake(ws: Any, *, expect: int = 2) -> list[dict]:
    """读掉握手帧，返回 `hello` 之后的 `expect` 条（默认 conn + log_meta）。"""
    hello = ws.receive_json()
    assert hello["t"] == "hello"
    return [ws.receive_json() for _ in range(expect)]


def await_res(ws: Any, limit: int = 30) -> dict:
    for _ in range(limit):
        frame = ws.receive_json()
        if frame.get("t") == "res":
            return frame
    raise AssertionError(f"没有等到 res 帧（已读 {limit} 条）")


def test_handshake_carries_vr_conn() -> None:
    vr = StubVr()
    app, _ = make_app(vr)
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            frames = drain_handshake(ws, expect=5)
    assert [f["t"] for f in frames] == ["conn", "log_meta", "vr_conn", "teleop_state",
                                        "ownership"]
    assert frames[2]["status"] == "waiting"


def test_vr_conn_carries_the_bridge_status() -> None:
    """页面把"桥不在线"说成下一步，靠的就是这一段（issue #14）。"""
    status = {"state": "ready_timeout", "mode": "systemd", "port": 8765,
              "command": None, "endpoint": None}
    app = create_app(Session(port_finder=lambda: None), vr=StubVr(),
                     bridge_status=status)
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            frames = drain_handshake(ws, expect=4)
    assert frames[2]["bridge"] == status


def test_vr_conn_is_replayed_for_a_late_listener() -> None:
    """`vr_conn` 只在"接入"与"状态变化"时报一条是**不够的**，所以它要定期重播。

    漏掉它的是最正常的那种情形 —— 桥一直连着、状态从头到尾没变过。页面那侧的 VR 模块
    是按路由懒加载的（`main.tsx` 的 `React.lazy`），它挂上监听时握手早过去了：
    本地实测 socket 在 532ms 收到 `vr_conn`、VR 那块 665ms 才注册监听。表现出来就是
    "桥明明连着，链路卡说未连接、臂映射卡永远灰着"—— 而这两处正决定操作员能不能开始遥操。

    这里直接驱动那个循环（不跑整个 app）：钉的是"没变化也要重播"，以及"没人看时不播"。
    """
    daemon = server.Daemon(Session(port_finder=lambda: None), vr=StubVr())
    seen: list[dict] = []
    daemon.broadcast = seen.append            # type: ignore[method-assign]

    async def run() -> None:
        task = asyncio.create_task(daemon._vr_conn_loop(interval=0.01))
        await asyncio.sleep(0.05)
        task.cancel()

    # 没有客户端时不播：对着空房间推状态只是白烧 CPU
    asyncio.run(run())
    assert seen == []

    daemon.clients = [object()]
    asyncio.run(run())
    assert seen and seen[0]["t"] == "vr_conn"
    assert seen[0]["status"] == "waiting"


def test_config_set_passes_the_teleop_settings_through_to_the_bridge(
        bridge: FakeBridge) -> None:
    """遥操参数（TCP 偏置 / home 位姿）走通用配置面 `vr.set_config` → `config.set`，参数原样过去。"""
    bridge.reply = {"ok": True, "code": "config_set",
                    "result": {"changed": ["teleop.q_home"], "applied": ["teleop.q_home"]}}
    vr = VrSession(endpoint=bridge.endpoint)
    vr.start()
    try:
        assert wait_until(lambda: vr.status == "waiting"), vr.conn_info()
        bridge.push("armA", {"arm_id": "armA"})
        assert wait_until(lambda: vr.status == "connected"), vr.conn_info()
        patch = {"config": {"teleop": {"q_home": "[0.0, 0.5, 0.0, -1.7, 0.0, 0.0, 0.0]"}}}
        receipt = vr.execute("vr.set_config", patch)
        assert receipt["code"] == "config_set"
        assert bridge.actions == [{"action": "config.set", **patch}]
    finally:
        vr.close()


def test_vr_action_returns_the_bridge_receipt() -> None:
    vr = StubVr(receipt={"ok": True, "code": "teleop_started", "result": {}})
    app, _ = make_app(vr)
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            drain_handshake(ws)
            ws.send_json({"t": "cmd", "id": 7, "m": "vr.teleop_start", "p": {}})
            res = await_res(ws)
    assert res["ok"] is True
    assert res["v"]["receipt"] == vr.receipt
    assert vr.calls == [("vr.teleop_start", {})]


def test_set_arm_devices_reaches_the_channel_with_its_params() -> None:
    """服务层只是**转达**：`p` 里的 devices 一个字不改地到通道上。

    桥拒绝时（`ok: false`）也如实回一条 `ok:false` 的 `res` —— 界面据此显示原因
    （同一个口给了两条臂、跟随服务还在跑、命令是自定义的…）。
    """
    vr = StubVr(receipt={"ok": False, "code": "Busy",
                         "error": {"type": "Busy", "message": "teleop 正在运行"}})
    app, _ = make_app(vr)
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            drain_handshake(ws)
            ws.send_json({"t": "cmd", "id": 9, "m": "vr.set_arm_devices",
                          "p": {"devices": {"armA": "/dev/serial/by-id/usb-A2"}}})
            res = await_res(ws)
    assert res["ok"] is False
    assert vr.calls == [("vr.set_arm_devices",
                         {"devices": {"armA": "/dev/serial/by-id/usb-A2"}})]


def test_set_config_reaches_the_channel_with_its_params() -> None:
    """`vr.set_config` 走 `vr.*` 分流到通道，参数原样进请求体。"""
    vr = StubVr(receipt={"ok": True, "code": "config_set",
                         "result": {"changed": ["effector.gripper_tcp_offset"]}})
    app, _ = make_app(vr)
    params = {"config": {"effector": {"gripper_tcp_offset": "[0.01, 0.02, 0.03]"}}}
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            drain_handshake(ws)
            ws.send_json({"t": "cmd", "id": 11, "m": "vr.set_config", "p": params})
            res = await_res(ws)
    assert res["ok"] is True
    assert vr.calls == [("vr.set_config", params)]


def test_teleop_start_requires_takeover_when_manual_holds_the_arm() -> None:
    """手动连接占着机械臂时, 直接开始遥操被拒 —— 只有显式 takeover 才有序交棒。"""
    vr = StubVr()
    session = Session(fake=True, reconnect=False,
                      poll_period=0.05, state_push_interval=0.05)
    app = create_app(session, vr=vr, repo_dist=Path("/nonexistent-ui"))
    try:
        assert session.connect() is True
        deadline = time.monotonic() + 5.0
        while not session.connected and time.monotonic() < deadline:
            time.sleep(0.01)
        assert session.connected
        daemon = app.state.daemon
        daemon._manual_arm_device = ownership.arm_device("fake", "fake")
        daemon._manual_arm_lease = daemon.ownership.claim(
            ownership.MANUAL, ownership.EXCLUSIVE,
            [ownership.arm_device("fake", "fake")], takeover=True)
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                drain_handshake(ws)
                ws.send_json({"t": "cmd", "id": 8, "m": "vr.teleop_start", "p": {}})
                res = await_res(ws)
                assert res["ok"] is False, res
                assert res["err"]["kind"] == "OwnershipConflict", res
                assert res["err"]["holder"]["owner"] == "manual", res
                assert vr.calls == [], "冲突被拒时不该碰桥"
                assert session.connected is True

                ws.send_json({"t": "cmd", "id": 9, "m": "vr.teleop_start",
                              "p": {"takeover": True, "viewer": "none"}})
                res = await_res(ws)
        assert res["ok"] is True, res
        assert res["v"]["handover"]["released"] is True
        assert res["v"]["handover"]["takeover"] is True
        assert session.connected is False, "交棒之后本进程不该还握着臂"
        assert session.wait_link_closed(0.0) is True, "交棒返回时串口还没关干净"
        assert daemon.ownership.owner_of(
            ownership.arm_device("fake", "fake").id) == ownership.VR
        assert vr.calls == [("vr.teleop_start", {"viewer": "none"})]
    finally:
        session.close()


def test_connect_is_refused_while_vr_holds_the_arm() -> None:
    """VR 持有租约时手动 connect 被拒, 并告诉界面是谁在用。"""
    vr = StubVr()
    session = Session(fake=True, reconnect=False,
                      poll_period=0.05, state_push_interval=0.05)
    app = create_app(session, vr=vr, repo_dist=Path("/nonexistent-ui"))
    try:
        daemon = app.state.daemon
        daemon._vr_lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE,
            [ownership.arm_device("fake", "fake")])
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                drain_handshake(ws)
                ws.send_json({"t": "connect", "id": 5})
                res = await_res(ws)
        assert res["ok"] is False, res
        assert res["err"]["kind"] == "OwnershipConflict", res
        assert res["err"]["holder"]["owner"] == "vr", res
        assert session.connected is False, "被拒的 connect 不该偷偷真去连"
    finally:
        session.close()


def test_connect_is_allowed_once_vr_lets_go() -> None:
    """VR 租约释放后 connect 照旧放行。"""
    vr = StubVr()
    session = Session(fake=True, reconnect=False,
                      poll_period=0.05, state_push_interval=0.05)
    app = create_app(session, vr=vr, repo_dist=Path("/nonexistent-ui"))
    try:
        daemon = app.state.daemon
        lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE,
            [ownership.arm_device("fake", "fake")])
        daemon.ownership.release(lease)
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                drain_handshake(ws)
                ws.send_json({"t": "connect", "id": 6})
                res = await_res(ws)
        assert res["ok"] is True, res
    finally:
        session.close()


def test_the_lease_follows_this_process_own_actions() -> None:
    """开始遥操成功才持有 VR 租约; 失败退回; 停止/急停后仍由 VR 持着 (follow 还在持位)。"""
    vr = StubVr()
    vr.status = "connected"
    session = Session(fake=True, reconnect=False,
                      poll_period=0.05, state_push_interval=0.05)
    app = create_app(session, vr=vr, repo_dist=Path("/nonexistent-ui"))
    device_id = ownership.arm_device("fake", "fake").id
    try:
        daemon = app.state.daemon
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                drain_handshake(ws)

                vr.receipt = {"ok": False, "code": "teleop_start_failed",
                              "error": {"type": "UpstreamRefused",
                                        "message": "跟随服务不可达"}}
                ws.send_json({"t": "cmd", "id": 7, "m": "vr.teleop_start", "p": {}})
                await_res(ws)
                assert daemon.ownership.owner_of(device_id) is None, \
                    "一次失败的开始遥操不该占着设备"

                vr.receipt = {"ok": True, "code": "teleop_started", "result": {}}
                ws.send_json({"t": "cmd", "id": 8, "m": "vr.teleop_start", "p": {}})
                await_res(ws)
                assert daemon.ownership.owner_of(device_id) == ownership.VR

                vr.receipt = {"ok": False, "code": "estop_sent_failed",
                              "error": {"type": "UpstreamRefused",
                                        "message": "跟随服务不可达"}}
                ws.send_json({"t": "cmd", "id": 9, "m": "vr.estop", "p": {}})
                res = await_res(ws)
                assert res["ok"] is False
                assert daemon._vr_link_cmd == "stop"
                # follow 可能还握着串口: 停止失败不把租约放掉。
                assert daemon.ownership.owner_of(device_id) == ownership.VR
    finally:
        session.close()


def test_bridge_refusal_comes_back_as_a_failed_res() -> None:
    """桥听见了但拒绝：`ok` 必须跟着桥走 —— 急停没停成不能显示成成功。"""
    vr = StubVr(receipt={"ok": False, "code": "estop_sent_failed",
                         "error": {"type": "UpstreamRefused",
                                   "message": "跟随服务不可达或拒绝"}})
    app, _ = make_app(vr)
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            drain_handshake(ws)
            ws.send_json({"t": "cmd", "id": 9, "m": "vr.estop", "p": {}})
            res = await_res(ws)
    assert res["ok"] is False
    assert res["err"]["msg"] == "跟随服务不可达或拒绝"
    assert res["err"]["receipt"]["code"] == "estop_sent_failed"


def test_unreachable_bridge_is_reported_as_such() -> None:
    vr = StubVr(error=VrBridgeUnreachableError("tcp/127.0.0.1:7447", "estop", "没有回执"))
    app, _ = make_app(vr)
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            drain_handshake(ws)
            ws.send_json({"t": "cmd", "id": 10, "m": "vr.estop", "p": {}})
            res = await_res(ws)
    assert res["ok"] is False
    assert "没有回执" in json.dumps(res["err"], ensure_ascii=False)


def test_no_vr_channel_answers_with_a_named_error() -> None:
    app, _ = make_app(None)
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            frames = drain_handshake(ws, expect=4)
            ws.send_json({"t": "cmd", "id": 11, "m": "vr.estop", "p": {}})
            res = await_res(ws)
    # 没有 vr_conn
    assert [f["t"] for f in frames] == ["conn", "log_meta", "teleop_state", "ownership"]
    assert res["ok"] is False
    assert res["err"]["kind"] == "VrNotAvailableError"


# ── 设备所有权：VR 预占夹爪 CAN + 释放时等桥进程退出 ─────────────────────────


def test_vr_snapshot_sync_claims_gripper_can_before_teleop() -> None:
    """桥快照里认到的夹爪 CAN 口与机械臂一起归 VR —— `teleop.start` 前手动夹爪就被挡住。

    CAN 没有内核级独占：不预占的话，手动夹爪和桥托管的 effector 会静默抢同一只夹爪。
    """
    vr = StubVr()
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    try:
        daemon._vr_reserved = True
        arm_path = "/dev/serial/by-id/usb-TEST"
        snap = {"arm": {"device": arm_path, "gripper": "can0"}}
        vr.snapshot_map = {"armA": snap}
        daemon._on_vr_event({"t": "vr_state", "state": snap})

        arm_id = ownership.resolve_arm_device(arm_path).id
        assert daemon.ownership.owner_of(arm_id) == ownership.VR
        assert daemon.ownership.owner_of("gripper:can0:8") == ownership.VR
        with pytest.raises(OwnershipConflict):
            daemon.ownership.claim(
                ownership.MANUAL, ownership.EXCLUSIVE,
                [ownership.gripper_device("can0", 0x08)])
    finally:
        session.close()


def test_vr_release_waits_for_bridge_processes_to_free_the_gripper_can() -> None:
    """交棒出夹爪 CAN 前要等桥的受管进程（effector / gripper_server 等）真的停下。"""
    vr = StubVr()
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    try:
        gripper = ownership.gripper_device("can0", 0x08)
        daemon._vr_lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE, [gripper])
        daemon._vr_reserved = True
        vr.snapshot_map = {"armA": {
            "processes": {"teleop": "stopped", "effector": "running",
                          "gripper_server": "running"},
            "effector": {"status": "running"},
        }}

        def stop_later() -> None:
            time.sleep(0.15)
            vr.snapshot_map["armA"]["processes"]["effector"] = "stopped"
            vr.snapshot_map["armA"]["processes"]["gripper_server"] = "stopped"
            vr.snapshot_map["armA"]["effector"]["status"] = "stopped"

        stopper = threading.Thread(target=stop_later)
        stopper.start()
        started = time.monotonic()
        try:
            assert daemon._vr_release_devices([gripper.id]) is True
        finally:
            stopper.join()
        assert time.monotonic() - started >= 0.1
        assert vr.calls == [("vr.stop_processes", {
            "processes": ["teleop", "effector", "gripper_server"]})]
        assert daemon._vr_reserved is False
    finally:
        session.close()


def test_vr_release_probes_gripper_service_when_bridge_is_unreachable() -> None:
    """桥不可达时不能直接把夹爪 CAN 当已释放：桥崩溃后 gripper_server 可能还在监听。"""
    listener = socket.socket()
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(4)
    port = listener.getsockname()[1]
    vr = StubVr(error=VrBridgeUnreachableError(
        "tcp/127.0.0.1:7447", "process.stop", "会话还没开起来"))
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    try:
        gripper = ownership.gripper_device("can0", 0x08)
        daemon._vr_lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE, [gripper])
        daemon._vr_reserved = True
        vr.snapshot_map = {"armA": {
            "processes": {"teleop": "stopped", "gripper_server": "running"},
            "effector": {"kind": "gripper", "remote": f"127.0.0.1:{port}",
                         "status": "running"},
        }}

        def close_later() -> None:
            time.sleep(0.15)
            listener.close()

        closer = threading.Thread(target=close_later)
        closer.start()
        started = time.monotonic()
        try:
            assert daemon._vr_release_devices([gripper.id]) is True
        finally:
            closer.join()
            listener.close()
        assert time.monotonic() - started >= 0.1
        assert daemon._vr_reserved is False
    finally:
        session.close()


def test_vr_release_port_stops_teleop_and_releases_lease_without_reclaim() -> None:
    vr = StubVr()
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    arm_path = "/dev/serial/by-id/usb-RELEASE-TEST"
    device = ownership.resolve_arm_device(arm_path)
    snap = {
        "arm": {"device": arm_path},
        "owner": "vr",
        "link": {"forward_enabled": True},
        "processes": {"follow_server": "running", "teleop": "running"},
    }
    try:
        vr.snapshot_map = {"armA": snap}
        daemon._vr_lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE, [device])
        daemon._vr_reserved = True
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                drain_handshake(ws)
                ws.send_json({"t": "cmd", "id": 20, "m": "vr.release_port", "p": {}})
                res = await_res(ws)
        assert res["ok"] is True, res
        assert res["v"] == {"released": True, "devices": [device.id]}
        assert vr.calls == [
            ("vr.teleop_stop", {}),
            ("vr.stop_processes", {"processes": ["follow_server", "teleop"]}),
        ]
        assert daemon.ownership.owner_of(device.id) is None
        assert daemon._vr_lease is None
        assert daemon._vr_reserved is False
        assert daemon._vr_released is True
        # 释放后的普通快照（含桥重启默认 forward_enabled=true）不自动收回串口
        released_snap = {
            "arm": {"device": arm_path},
            "owner": "none",
            "link": {"forward_enabled": True},
            "processes": {"follow_server": "stopped", "teleop": "stopped"},
        }
        daemon._on_vr_event({"t": "vr_state", "state": released_snap})
        assert daemon.ownership.owner_of(device.id) is None
    finally:
        session.close()


def test_vr_release_port_after_manual_takeover_is_a_noop() -> None:
    vr = StubVr()
    app, session = make_app(vr)
    daemon = app.state.daemon
    device = ownership.arm_device("LATE-RELEASE")
    try:
        daemon._vr_lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE, [device])
        manual, _ = daemon._acquire_manual_arm_lease(device, takeover=True)
        vr.calls.clear()
        assert daemon._vr_release_port() == {"released": False, "devices": []}
        assert vr.calls == []
        assert daemon.ownership.lease_for(device.id) is manual
    finally:
        session.close()


def test_vr_release_port_blocks_when_stop_cannot_be_confirmed() -> None:
    vr = StubVr(receipt={
        "ok": False, "code": "teleop_stopped_failed",
        "error": {"type": "UpstreamRefused", "message": "跟随服务不可达或拒绝"},
    })
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    arm_path = "/dev/serial/by-id/usb-RELEASE-TEST"
    device = ownership.resolve_arm_device(arm_path)
    try:
        vr.snapshot_map = {"armA": {
            "arm": {"device": arm_path},
            "owner": "vr",
            "processes": {"follow_server": "running"},
        }}
        daemon._vr_lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE, [device])
        daemon._vr_reserved = True
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                drain_handshake(ws)
                ws.send_json({"t": "cmd", "id": 21, "m": "vr.release_port", "p": {}})
                res = await_res(ws)
        assert res["ok"] is False, res
        assert res["err"]["kind"] == "VrReleaseBlockedError"
        assert res["err"]["reason"] == "vr_stop_unconfirmed"
        assert "跟随服务不可达或拒绝" in res["err"]["msg"]
        assert vr.calls == [("vr.teleop_stop", {})]
        assert daemon.ownership.owner_of(device.id) == ownership.VR
        assert daemon._vr_lease is not None
        assert daemon._vr_released is False
    finally:
        session.close()


def test_vr_release_port_failure_keeps_lease_and_allows_retry(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    if os.name != "posix":
        pytest.skip("flock 只在 POSIX 上有意义")
    import fcntl
    monkeypatch.setattr(ownership, "CLOSE_TIMEOUT_S", 0.2)
    port_path = tmp_path / "ttyACM-test"
    port_path.write_text("")
    vr = StubVr()
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    arm_path = "/dev/serial/by-id/usb-RELEASE-TEST"
    device = ownership.Device("arm:RELEASE-TEST", ownership.ARM, "RELEASE-TEST",
                              str(port_path))
    try:
        vr.snapshot_map = {"armA": {
            "arm": {"device": arm_path},
            "owner": "vr",
            "processes": {"follow_server": "running"},
        }}
        daemon._vr_lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE, [device])
        daemon._vr_reserved = True
        held = os.open(port_path, os.O_RDWR)
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                drain_handshake(ws)
                ws.send_json({"t": "cmd", "id": 22, "m": "vr.release_port", "p": {}})
                res = await_res(ws)
                assert res["ok"] is False, res
                assert res["err"]["reason"] == "vr_release_failed"
                assert daemon.ownership.owner_of(device.id) == ownership.VR

                os.close(held)
                ws.send_json({"t": "cmd", "id": 23, "m": "vr.release_port", "p": {}})
                retry = await_res(ws)
        assert retry["ok"] is True, retry
        assert daemon.ownership.owner_of(device.id) is None
        assert daemon._vr_released is True
    finally:
        session.close()

@pytest.mark.parametrize(("vr", "reason"), [
    (StubVr(receipt={"ok": False, "code": "teleop_stopped_failed",
                     "error": {"type": "UpstreamRefused",
                               "message": "跟随服务不可达或拒绝"}}),
     "vr_stop_unconfirmed"),
    (StubVr(error=VrBridgeUnreachableError(
        "tcp/127.0.0.1:7447", "teleop.stop", "没有回执")),
     "vr_bridge_unreachable"),
])
def test_vr_release_port_blocks_when_stop_state_is_unknown(vr: StubVr,
                                                           reason: str) -> None:
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    arm_path = "/dev/serial/by-id/usb-RELEASE-TEST"
    device = ownership.resolve_arm_device(arm_path)
    try:
        daemon._vr_lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE, [device])
        daemon._vr_reserved = True
        daemon._vr_link_cmd = "start"
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                drain_handshake(ws)
                ws.send_json({"t": "cmd", "id": 24, "m": "vr.release_port", "p": {}})
                res = await_res(ws)
        assert res["ok"] is False, res
        assert res["err"]["kind"] == "VrReleaseBlockedError"
        assert res["err"]["reason"] == reason
        assert vr.calls == [("vr.teleop_stop", {})]
        assert daemon.ownership.owner_of(device.id) == ownership.VR
        assert daemon._vr_lease is not None
        assert daemon._vr_released is False
        assert daemon._vr_link_cmd == "start"
    finally:
        session.close()


def test_refused_stop_requires_fresh_stopped_evidence_for_every_arm() -> None:
    vr = StubVr(receipt={"ok": False, "code": "teleop_stopped_failed"})
    app, session = make_app(vr)
    daemon = app.state.daemon
    idle = {"ts": int(time.time() * 1000), "owner": "none", "link": {"state": "idle"},
            "processes": {"follow_server": "stopped"}}
    try:
        daemon._on_vr_event({"t": "vr_state", "arm": "armA", "state": idle})
        stale = dict(idle, ts=0)
        vr.snapshot_map = {"armA": idle, "armB": stale}
        daemon._on_vr_event({"t": "vr_state", "arm": "armB", "state": stale,
                             "stamp": time.monotonic() - server.SNAPSHOT_STALE_S - 1})
        with pytest.raises(VrReleaseBlockedError):
            daemon._vr_stop_teleop()
        for other in ({}, dict(idle, ts=1, link={"state": "unknown"}),
                      dict(idle, ts=2, processes={"follow_server": "unknown"}),
                      dict(idle, ts=3, processes={"teleop": "stopped"})):
            vr.snapshot_map = {"armA": idle, "armB": other}
            daemon._on_vr_event({"t": "vr_state", "arm": "armB", "state": other})
            with pytest.raises(VrReleaseBlockedError):
                daemon._vr_stop_teleop()

        vr.snapshot_map = {"armA": idle}
        daemon._vr_stop_teleop()  # Already idle, no running service to latch.
        vr.receipt = {"ok": True}
        daemon._vr_discovered_arms = [ownership.arm_device("START-TEST")]
        daemon._vr_start_teleop({}, takeover=False)
        vr.receipt = {"ok": False}
        with pytest.raises(VrReleaseBlockedError):
            daemon._vr_release_port()
        assert daemon._vr_lease is not None
        assert vr.calls[-1] == ("vr.teleop_stop", {})
    finally:
        session.close()


def test_refused_stop_rejects_reordered_and_pre_start_idle_frames(
        monkeypatch: pytest.MonkeyPatch) -> None:
    vr = StubVr(receipt={"ok": False})
    app, session = make_app(vr)
    daemon = app.state.daemon
    daemon._vr_discovered_arms = [ownership.arm_device("ORDER-TEST")]
    idle = {"owner": "none", "link": {"state": "idle"},
            "processes": {"follow_server": "stopped"}}

    def push(snap: dict) -> None:
        vr.snapshot_map = {"armA": snap}
        daemon._on_vr_event({"t": "vr_state", "arm": "armA", "state": snap})

    try:
        now = int(time.time() * 1000)
        push({"ts": now, "owner": "vr"})
        push(dict(idle, ts=now - 50))
        with pytest.raises(VrReleaseBlockedError):
            daemon._vr_stop_teleop()
        push(dict(idle, ts=now + 100))
        vr.receipt = {"ok": True}
        daemon._vr_start_teleop({}, takeover=False)
        vr.receipt = {"ok": False}
        monkeypatch.setattr(time, "time", lambda: (now + 200) / 1000)
        with pytest.raises(VrReleaseBlockedError):
            daemon._vr_stop_teleop()
    finally:
        session.close()


def test_vr_start_waits_for_release_port_to_finish() -> None:
    vr = BlockingVr("vr.teleop_stop")
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    arm_path = "/dev/serial/by-id/usb-RACE-TEST"
    device = ownership.resolve_arm_device(arm_path)
    active = {"arm": {"device": arm_path}, "owner": "vr",
              "link": {"state": "following"}}
    results: dict[str, Any] = {}

    def run_release() -> None:
        results["release"] = daemon._vr_release_port()

    def run_start() -> None:
        results["start"] = daemon._vr_start_teleop({}, takeover=False)

    try:
        vr.snapshot_map = {"armA": active}
        initial = daemon.ownership.claim(ownership.VR, ownership.EXCLUSIVE, [device])
        daemon._vr_lease = initial
        daemon._vr_reserved = True
        release_thread = threading.Thread(target=run_release)
        release_thread.start()
        assert vr.entered.wait(5.0)
        start_thread = threading.Thread(target=run_start)
        start_thread.start()
        time.sleep(0.1)
        assert start_thread.is_alive(), "释放没完成前开始遥操不该抢跑"
        assert vr.calls == [("vr.teleop_stop", {})]
        vr.proceed.set()
        release_thread.join(5.0)
        start_thread.join(5.0)
        assert not release_thread.is_alive() and not start_thread.is_alive()
        assert results["release"] == {"released": True, "devices": [device.id]}
        assert results["start"]["ok"] is True
        assert vr.calls == [("vr.teleop_stop", {}), ("vr.teleop_start", {})]
        assert daemon.ownership.owner_of(device.id) == ownership.VR
        assert daemon._vr_lease is not None and daemon._vr_lease is not initial
        assert daemon._vr_reserved is True
        assert daemon._vr_released is False
        assert daemon._vr_link_cmd == "start"
    finally:
        vr.proceed.set()
        session.close()


@pytest.mark.parametrize("takeover", [False, True])
def test_expired_vr_start_never_claims_or_dispatches(
        monkeypatch: pytest.MonkeyPatch, takeover: bool) -> None:
    vr = StubVr()
    app, session = make_app(vr)
    daemon = app.state.daemon
    device = ownership.arm_device("QUEUE-TEST")
    daemon._vr_discovered_arms = [device]
    manual = None
    if takeover:
        manual = daemon.ownership.claim(ownership.MANUAL, ownership.EXCLUSIVE, [device])
    release = Mock()
    monkeypatch.setattr(daemon.manual_owner, "release", release)
    monkeypatch.setattr(server, "VR_ACTION_TIMEOUT_S", 0.05)
    reply = AsyncMock()
    monkeypatch.setattr(daemon, "_send_direct", reply)

    async def run() -> None:
        with daemon.ownership._claims_lock if takeover else daemon._vr_handoff_lock:
            await daemon._run_vr_command(None, None, 1, "vr.teleop_start", {"takeover": takeover})
            assert reply.await_args.args[2]["err"]["kind"] == "CommandTimeoutError"

    try:
        asyncio.run(run())  # Wait for the queued worker after unlocking.
        release.assert_not_called()
        assert daemon.ownership.lease_for(device.id) is manual
        assert vr.calls == []
        assert daemon._vr_lease is None
    finally:
        session.close()


def test_vr_release_port_waits_for_teleop_start_to_finish() -> None:
    vr = BlockingVr("vr.teleop_start")
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    arm_path = "/dev/serial/by-id/usb-RACE-TEST"
    device = ownership.resolve_arm_device(arm_path)
    active = {"arm": {"device": arm_path}, "owner": "vr",
              "link": {"state": "following"}}
    results: dict[str, Any] = {}

    def run_start() -> None:
        results["start"] = daemon._vr_start_teleop({}, takeover=False)

    def run_release() -> None:
        results["release"] = daemon._vr_release_port()

    try:
        vr.snapshot_map = {"armA": active}
        start_thread = threading.Thread(target=run_start)
        start_thread.start()
        assert vr.entered.wait(5.0)
        assert daemon.ownership.owner_of(device.id) == ownership.VR
        release_thread = threading.Thread(target=run_release)
        release_thread.start()
        time.sleep(0.1)
        assert release_thread.is_alive(), "开始遥操没完成前不该释放串口"
        assert vr.calls == [("vr.teleop_start", {})]
        vr.proceed.set()
        start_thread.join(5.0)
        release_thread.join(5.0)
        assert not start_thread.is_alive() and not release_thread.is_alive()
        assert results["start"]["ok"] is True
        assert results["release"] == {"released": True, "devices": [device.id]}
        assert vr.calls == [("vr.teleop_start", {}), ("vr.teleop_stop", {})]
        assert daemon.ownership.owner_of(device.id) is None
        assert daemon._vr_lease is None
        assert daemon._vr_released is True
        assert daemon._vr_link_cmd == "stop"
    finally:
        vr.proceed.set()
        session.close()


@pytest.mark.parametrize("saw_idle", [True, False])
def test_vr_release_port_tracks_confirmed_external_restart(saw_idle: bool) -> None:
    vr = StubVr()
    session = Session(port_finder=lambda: None)
    app = create_app(session, vr=vr)
    daemon = app.state.daemon
    arm_path = "/dev/serial/by-id/usb-RELEASE-TEST"
    device = ownership.resolve_arm_device(arm_path)
    active = {
        "ts": 100,
        "arm": {"device": arm_path},
        "owner": "vr",
        "link": {"state": "following"},
        "processes": {"follow_server": "running"},
    }
    if not saw_idle:
        active["processes_detail"] = {"follow_server": {"pid": 10}}
    idle = {
        "ts": 200,
        "arm": {"device": arm_path},
        "owner": "none",
        "link": {"forward_enabled": True},
        "processes": {"follow_server": "stopped", "teleop": "stopped"},
    }
    try:
        vr.snapshot_map = {"armA": active}
        daemon._vr_lease = daemon.ownership.claim(
            ownership.VR, ownership.EXCLUSIVE, [device])
        daemon._vr_reserved = True
        assert daemon._vr_release_port() == {
            "released": True, "devices": [device.id]}
        assert daemon.ownership.owner_of(device.id) is None

        delayed = [active, dict(active, ts=125)]
        if saw_idle:
            delayed.extend([idle, dict(active, ts=150), dict(idle, ts=300)])
        for snap in delayed:
            vr.snapshot_map = {"armA": snap}
            daemon._on_vr_event({"t": "vr_state", "arm": "armA", "state": snap})
            assert daemon.ownership.owner_of(device.id) is None
            assert daemon._vr_released is True

        active = dict(active, ts=400)
        if not saw_idle:
            active["processes_detail"] = {"follow_server": {"pid": 20}}
        vr.snapshot_map = {"armA": active}
        daemon._on_vr_event({"t": "vr_state", "arm": "armA", "state": active})
        assert daemon.ownership.owner_of(device.id) == ownership.VR
        assert daemon._vr_lease is not None
        assert daemon._vr_reserved is True
        assert daemon._vr_released is False

        assert daemon._vr_release_port() == {
            "released": True, "devices": [device.id]}
        assert daemon.ownership.owner_of(device.id) is None
    finally:
        session.close()
