"""设备所有权与租约 (issue #334) —— 身份、独占、有序交棒、异常释放、ownership 帧。"""
from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import List

import pytest
from fastapi.testclient import TestClient

from litearm_studio_daemon import netports, ownership, ports
from litearm_studio_daemon.errors import OwnershipConflict
from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session

VERSION = "9.9.9-test"
ARM = ownership.arm_device("3244386E3233", "/dev/ttyACM0")
GRIPPER = ownership.gripper_device("can0", 0x08)


class _Adapter(ownership.OwnerAdapter):
    def __init__(self, owner: str, label: str, events: List[str] | None = None,
                 fail: bool = False) -> None:
        self.owner = owner
        self.label = label
        self.events = events if events is not None else []
        self.fail = fail

    def release(self, devices) -> None:
        self.events.append(f"release:{self.owner}:{','.join(devices)}")
        if self.fail:
            raise RuntimeError("release failed")


# ------------------------------------------------------------------ 独占租约

def test_claim_is_exclusive_and_refuses_with_the_current_holder() -> None:
    reg = ownership.DeviceRegistry()
    reg.register_adapter(_Adapter("manual", "手动控制"))
    reg.register_adapter(_Adapter("vr", "VR"))
    lease = reg.claim("manual", ownership.EXCLUSIVE, [ARM])
    assert lease.owner == "manual" and lease.devices == (ARM.id,)
    assert reg.owner_of(ARM.id) == "manual"
    # 同一持有者重复申请自己已持有的设备 = 幂等。
    assert reg.claim("manual", ownership.EXCLUSIVE, [ARM]).id == lease.id
    # 别人被拒绝, 且错误里带着当前持有者 (界面据此显示"谁在用"并给出接管)。
    with pytest.raises(OwnershipConflict) as err:
        reg.claim("vr", ownership.EXCLUSIVE, [ARM])
    info = err.value
    assert info.device["id"] == ARM.id
    assert info.holder["owner"] == "manual"
    assert info.holder["label"] == "手动控制"
    assert info.holder["abnormal"] is None
    assert reg.owner_of(ARM.id) == "manual"
    reg.release(lease)
    assert reg.owner_of(ARM.id) is None


def test_device_identity_uses_serial_number_not_the_tty_name(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """同一序列号换了 ttyACM 编号仍是同一台设备; 不同序列号是不同设备。"""
    monkeypatch.setattr(ports, "_pyserial_devices", lambda: [
        ("/dev/ttyACM0", ports.STM32_VID_PID, "AAA"),
        ("/dev/ttyACM1", ports.STM32_VID_PID, "BBB"),
    ])
    reg = ownership.DeviceRegistry()
    reg.register_adapter(_Adapter("manual", "手动控制"))
    reg.register_adapter(_Adapter("vr", "VR"))
    lease = reg.claim("manual", ownership.EXCLUSIVE,
                      [ownership.resolve_arm_device("/dev/ttyACM0")])
    assert lease.devices == ("arm:AAA",)
    # 另一条臂 (BBB) 是另一台设备, 可以归 vr。
    vr_lease = reg.claim("vr", ownership.EXCLUSIVE,
                         [ownership.resolve_arm_device("/dev/ttyACM1")])
    assert vr_lease.devices == ("arm:BBB",)
    # 两条臂的 ttyACM 编号互换 (实测过): 同一个序列号 AAA 认到的仍是 manual
    # 那一台, 所以 vr 在 ttyACM1 上再申请会被 manual 拒掉。
    monkeypatch.setattr(ports, "_pyserial_devices", lambda: [
        ("/dev/ttyACM0", ports.STM32_VID_PID, "BBB"),
        ("/dev/ttyACM1", ports.STM32_VID_PID, "AAA"),
    ])
    with pytest.raises(OwnershipConflict) as err:
        reg.claim("vr", ownership.EXCLUSIVE,
                  [ownership.resolve_arm_device("/dev/ttyACM1")])
    assert err.value.device["id"] == "arm:AAA"
    assert err.value.holder["owner"] == "manual"
    assert reg.owner_of(ownership.arm_device("AAA", "/dev/ttyACM5").id) == "manual"
    # 夹爪身份 = CAN 通道 + CAN id。
    assert ownership.gripper_device("can0", 0x08).id == "gripper:can0:8"
    assert ownership.gripper_device("can1", 0x08).id != GRIPPER.id
    assert ownership.gripper_device("can0", 0x09).id != GRIPPER.id


def test_serial_for_port_reads_the_usb_descriptor(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ports, "_pyserial_devices", lambda: [
        ("/dev/ttyACM0", ports.STM32_VID_PID, "3244386E3233"),
        ("/dev/ttyACM1", ports.STM32_VID_PID, "355035373333"),
        ("/dev/ttyUSB0", None, None),
    ])
    assert ports.serial_for_port("/dev/ttyACM0") == "3244386E3233"
    assert ports.serial_for_port("/dev/ttyACM1") == "355035373333"
    assert ports.serial_for_port("/dev/ttyUSB0") is None
    assert ownership.resolve_arm_device("/dev/ttyACM0").id == "arm:3244386E3233"
    # 读不到序列号时退回端口名 (稳定但不如序列号)。
    assert ownership.resolve_arm_device("/dev/ttyUSB0").id == "arm:port:/dev/ttyUSB0"


def test_serial_for_port_resolves_by_id_symlinks(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`/dev/serial/by-id/...` (软链) 也要认成 pyserial 枚举到的同一台臂。"""
    target = tmp_path / "ttyACM0"
    target.write_text("", encoding="utf-8")
    by_id = tmp_path / "by-id"
    by_id.mkdir()
    link = by_id / "usb-STMicroelectronics_STM32-if01"
    link.symlink_to(target)
    monkeypatch.setattr(ports, "_pyserial_devices", lambda: [
        (str(target), ports.STM32_VID_PID, "385B33563134"),
    ])
    assert ports.serial_for_port(str(link)) == "385B33563134"
    assert ownership.resolve_arm_device(str(link)).id == "arm:385B33563134"


# ------------------------------------------------------------------ 有序交棒

def test_takeover_releases_the_old_owner_before_granting() -> None:
    events: List[str] = []
    reg = ownership.DeviceRegistry()
    reg.register_adapter(_Adapter("manual", "手动控制", events))
    new_adapter = _Adapter("vr", "VR", events)
    reg.register_adapter(new_adapter)
    reg.claim("manual", ownership.EXCLUSIVE, [ARM])

    def on_change(snapshot: dict) -> None:
        for d in snapshot["devices"]:
            events.append(f"frame:{d['id']}:{d['owner']}")

    reg.add_listener(on_change)
    lease = reg.claim("vr", ownership.EXCLUSIVE, [ARM], takeover=True)
    assert lease.owner == "vr"
    assert reg.owner_of(ARM.id) == "vr"
    # 顺序: 原持有者先完成释放, 新租约才生效 (ownership 帧在交接过程中更新)。
    assert events.index(f"release:manual:{ARM.id}") < events.index("frame:arm:3244386E3233:vr")
    assert not any(e.startswith("release:vr:") for e in events)


def test_failed_release_leaves_the_old_lease_in_place() -> None:
    reg = ownership.DeviceRegistry()
    reg.register_adapter(_Adapter("manual", "手动控制", fail=True))
    old = reg.claim("manual", ownership.EXCLUSIVE, [ARM])
    with pytest.raises(RuntimeError, match="release failed"):
        reg.claim("vr", ownership.EXCLUSIVE, [ARM], takeover=True)
    assert reg.owner_of(ARM.id) == "manual"
    assert reg.lease_for(ARM.id) == old


def test_manual_release_disables_then_disconnects_then_waits_for_closure() -> None:
    events: List[str] = []

    class _StubSession:
        connected = True

        def execute(self, method, params=None, **kwargs):
            events.append(f"execute:{method}")
            return None

        def state(self):
            return {"enabled": False}

        def disconnect(self):
            events.append("disconnect")
            self.connected = False
            return True

        def wait_link_closed(self, timeout_s=3.0):
            events.append("wait_link_closed")
            return True

        def arm_info(self):
            return {"status": "connected"}

        def firmware_running(self):
            return False

    stub = _StubSession()
    ownership.ManualOwner(stub).release_arm()
    assert events == ["execute:disable", "disconnect", "wait_link_closed"]


def test_handover_is_refused_when_closure_is_not_confirmed() -> None:
    class _StubSession:
        connected = True

        def execute(self, method, params=None, **kwargs):
            return None

        def state(self):
            return {"enabled": False}

        def disconnect(self):
            self.connected = False
            return True

        def wait_link_closed(self, timeout_s=3.0):
            return False

        def arm_info(self):
            return {"status": "connected"}

        def firmware_running(self):
            return False

    reg = ownership.DeviceRegistry()
    reg.register_adapter(ownership.ManualOwner(_StubSession()))
    old = reg.claim("manual", ownership.EXCLUSIVE, [ARM])
    with pytest.raises(RuntimeError, match="串口未在"):
        reg.claim("vr", ownership.EXCLUSIVE, [ARM], takeover=True)
    # 设备没确认关闭 ⇒ 新持有者拿不到租约, 旧租约保持。
    assert reg.owner_of(ARM.id) == "manual"
    assert reg.lease_for(ARM.id) == old


# ------------------------------------------------------------------ 异常释放

def test_abnormal_release_blocks_until_an_explicit_takeover() -> None:
    reg = ownership.DeviceRegistry()
    reg.register_adapter(_Adapter("manual", "手动控制"))
    lease = reg.claim("manual", ownership.EXCLUSIVE, [GRIPPER])
    reg.release(lease, abnormal=("crash", "worker 进程退出"))
    assert reg.owner_of(GRIPPER.id) is None
    snap = reg.snapshot()
    assert snap["devices"][0]["owner"] is None
    assert snap["devices"][0]["abnormal"]["reason"] == "crash"

    with pytest.raises(OwnershipConflict) as err:
        reg.claim("vr", ownership.EXCLUSIVE, [GRIPPER])
    assert err.value.reason == "abnormal_release"
    assert err.value.holder["abnormal"]["reason"] == "crash"
    # 显式接管清掉异常标记并授予租约。
    lease2 = reg.claim("vr", ownership.EXCLUSIVE, [GRIPPER], takeover=True)
    assert lease2.owner == "vr"
    assert reg.snapshot()["devices"][0]["abnormal"] is None


# ------------------------------------------------------------------ VR / 遥操适配器

def test_vr_owner_stops_teleop_before_releasing_devices() -> None:
    events: List[str] = []
    owner = ownership.VrOwner(
        stop_teleop=lambda: events.append("vr.teleop_stop"),
        release_devices=lambda devices: events.append(
            f"release:{','.join(devices)}"),
        status=lambda: {"bridge": "connected"})
    reg = ownership.DeviceRegistry()
    reg.register_adapter(owner)
    reg.claim("vr", ownership.EXCLUSIVE, [ARM])
    lease = reg.claim("manual", ownership.EXCLUSIVE, [ARM], takeover=True)
    assert lease.owner == "manual"
    assert events == ["vr.teleop_stop", f"release:{ARM.id}"]
    assert owner.status() == {"bridge": "connected"}


def test_teleop_owner_releases_in_the_required_order() -> None:
    events: List[str] = []

    class _ArmWorker:
        def __init__(self, name: str) -> None:
            self.name = name

        def stop_teleop(self) -> None:
            events.append(f"{self.name}:stop_teleop")

        def hold_position(self) -> None:
            events.append(f"{self.name}:hold_position")

        def close_link(self) -> None:
            events.append(f"{self.name}:close_link")

        def close_serial(self) -> None:
            events.append(f"{self.name}:close_serial")

        def wait_exit(self, timeout_s: float) -> bool:
            events.append(f"{self.name}:wait_exit")
            return True

    class _GripWorker:
        name = "grip"

        def stop_teleop(self) -> None:
            events.append("grip:stop_teleop")

        def close_link(self) -> None:
            events.append("grip:close_link")

        def close_serial(self) -> None:
            events.append("grip:close_serial")

        def wait_exit(self, timeout_s: float) -> bool:
            events.append("grip:wait_exit")
            return True

    reg = ownership.DeviceRegistry()
    reg.register_adapter(ownership.TeleopOwner([_ArmWorker("master"), _ArmWorker("slave")],
                                               [_GripWorker()]))
    reg.claim("teleop", ownership.EXCLUSIVE, [ARM, GRIPPER])
    reg.claim("manual", ownership.EXCLUSIVE, [ARM, GRIPPER], takeover=True)

    def first(prefix: str) -> int:
        return next(i for i, e in enumerate(events) if e.startswith(prefix))

    # 停遥操 → movej 持位 → 关 zenoh → 关串口 → 等进程退出; 整步完成后才进下一步。
    assert first("master:stop_teleop") < first("slave:stop_teleop") < first("grip:stop_teleop")
    assert first("grip:stop_teleop") < first("master:hold_position")
    assert first("slave:hold_position") < first("master:close_link")
    assert first("slave:close_link") < first("grip:close_link")
    assert first("grip:close_link") < first("master:close_serial")
    assert first("grip:close_serial") < first("master:wait_exit")
    assert first("master:wait_exit") < first("grip:wait_exit")
    assert not any("disable" in e for e in events), "遥操结束必须 movej 持位, 不能失能"


def test_teleop_owner_refuses_handover_while_a_worker_is_still_alive() -> None:
    class _StuckWorker:
        name = "slave"

        def stop_teleop(self) -> None:
            pass

        def hold_position(self) -> None:
            pass

        def close_link(self) -> None:
            pass

        def close_serial(self) -> None:
            pass

        def wait_exit(self, timeout_s: float) -> bool:
            return False

    reg = ownership.DeviceRegistry()
    reg.register_adapter(ownership.TeleopOwner([_StuckWorker()]))
    old = reg.claim("teleop", ownership.EXCLUSIVE, [ARM])
    with pytest.raises(RuntimeError, match="slave"):
        reg.claim("manual", ownership.EXCLUSIVE, [ARM], takeover=True)
    assert reg.owner_of(ARM.id) == "teleop"
    assert reg.lease_for(ARM.id) == old


# ------------------------------------------------------------------ 端口分配

def test_port_defaults_do_not_collide_and_http_moved_off_8765() -> None:
    assert netports.DEFAULT_HTTP_PORT != 8765
    reg = netports.PortRegistry.default()
    reg.register(netports.ROLE_HTTP, netports.DEFAULT_HTTP_PORT)
    values = list(reg.snapshot().values())
    assert len(values) == len(set(values)), "端口表里有重复端口"
    assert reg.get(netports.ROLE_BRIDGE) == 8765
    assert reg.get(netports.ROLE_TELEOP_ARM) == 17447
    assert reg.get(netports.ROLE_TELEOP_GRIPPER) == 17448
    with pytest.raises(netports.PortConflict):
        reg.register("other", 8765)


def test_registry_check_detects_an_occupied_port() -> None:
    import socket

    reg = netports.PortRegistry.default()
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as holder:
        holder.bind(("127.0.0.1", 0))
        holder.listen(1)
        busy = holder.getsockname()[1]
        reg.register("probe", busy)
        assert reg.available("probe") is False
        with pytest.raises(netports.PortUnavailable):
            reg.check("probe")
    assert reg.available("probe") is True


def test_bridge_and_teleop_ports_can_be_explicit_and_are_checked() -> None:
    import socket

    reg = netports.PortRegistry.default(
        bridge_port=9001, teleop_arm_port=9002, teleop_gripper_port=9003)
    assert reg.snapshot() == {
        netports.ROLE_BRIDGE: 9001,
        netports.ROLE_TELEOP_ARM: 9002,
        netports.ROLE_TELEOP_GRIPPER: 9003,
    }
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as holder:
        holder.bind(("127.0.0.1", 0))
        holder.listen(1)
        busy = holder.getsockname()[1]
        occupied = netports.PortRegistry.default(teleop_arm_port=busy)
        with pytest.raises(netports.PortUnavailable):
            occupied.check(netports.ROLE_TELEOP_ARM)


def test_health_reports_the_explicit_port_registry() -> None:
    session = Session(fake=True, reconnect=False)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"),
                     bridge_port=9001, teleop_arm_port=9002,
                     teleop_gripper_port=9003)
    try:
        with TestClient(app) as client:
            ports = client.get("/api/health").json()["ports"]
        assert ports == {"bridge": 9001, "teleop.arm": 9002,
                         "teleop.gripper": 9003, "http": netports.DEFAULT_HTTP_PORT}
    finally:
        session.close()


# ------------------------------------------------------------------ ownership 帧

def _wait(pred, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(0.01)
    return False


class _Reader:
    """保留跳过的帧 —— `res` 与 `ownership` 可能以任意先后到达。"""

    def __init__(self, ws) -> None:
        self.ws = ws
        self.seen: List[dict] = []

    def until(self, tag: str, predicate=None, limit: int = 200) -> dict:
        for frame in list(self.seen):
            if frame.get("t") == tag and (predicate is None or predicate(frame)):
                self.seen.remove(frame)
                return frame
        for _ in range(limit):
            frame = self.ws.receive_json()
            if frame.get("t") == tag and (predicate is None or predicate(frame)):
                return frame
            self.seen.append(frame)
        raise AssertionError(f"没有等到 {tag} 帧")


def test_upgrade_adapter_takes_the_lease_and_hands_it_back_to_manual() -> None:
    import base64

    from litearm_studio_daemon.dfu import fake as fake_engine

    def record(off: int, typ: int, data: bytes) -> str:
        body = bytes([len(data), (off >> 8) & 0xFF, off & 0xFF, typ]) + data
        return ":" + (body + bytes([(-sum(body)) & 0xFF])).hex().upper()

    payload = b"Litearm1.9.0-7J\x00\x00\x00\x00"
    lines = [record(0, 0x04, b"\x08\x00")]
    for off in range(0, len(payload), 16):
        lines.append(record(off, 0x00, payload[off:off + 16]))
    lines.append(":00000001FF")
    text = ("\n".join(lines) + "\n").encode()

    session = Session(fake=True, poll_period=0.02, state_push_interval=0.05,
                      dfu_engine=fake_engine.FakeEngine(steps=3))
    reg = ownership.DeviceRegistry()
    reg.register_adapter(ownership.ManualOwner(session))
    reg.register_adapter(ownership.UpgradeOwner(session))
    session.set_ownership(reg)
    seen: List[str] = []
    reg.add_listener(lambda snap: seen.append(
        snap["devices"][0]["owner"] + ":" + (snap["devices"][0]["abnormal"] or {}).get("reason", "")))
    try:
        assert session.connect() is True
        assert _wait(lambda: session.connected)
        reg.claim(ownership.MANUAL, ownership.EXCLUSIVE,
                  [ownership.arm_device("fake", "fake")])
        token = session.execute("firmware_inspect", {
            "name": "fw.hex", "data": base64.b64encode(text).decode()})["token"]
        session.execute("firmware_upgrade", {"token": token, "confirm": True})
        assert _wait(lambda: session._upgrading is False and session.connected)
        assert "upgrade:" in seen, seen
        assert reg.owner_of("arm:fake") == "manual"
        assert reg.snapshot()["devices"][0]["abnormal"] is None
    finally:
        session.close()


def test_ownership_frame_publishes_claims_refusals_and_handover() -> None:
    session = Session(fake=True, reconnect=False,
                      poll_period=0.02, state_push_interval=0.05)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    daemon = app.state.daemon
    released: List[str] = []
    daemon.ownership.register_adapter(_Adapter("vr", "VR", released))
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _Reader(ws)
                assert reader.until("hello")
                assert reader.until("conn")
                # 握手时发一份空的所有权快照。
                handshake = reader.until("ownership")
                assert handshake["devices"] == []

                # 手动连接 ⇒ 租约归 manual, 推 ownership 帧。
                ws.send_json({"t": "connect", "id": 1})
                res = reader.until("res", lambda f: f.get("id") == 1)
                assert res["ok"] is True
                owned = reader.until(
                    "ownership",
                    lambda f: any(d["owner"] == "manual" for d in f["devices"]))
                arm = owned["devices"][0]
                assert arm["id"] == "arm:fake" and arm["kind"] == "arm"
                assert arm["ownerLabel"] == "手动控制"

                # 断开 ⇒ 等串口关闭后释放租约。
                ws.send_json({"t": "disconnect", "id": 2})
                res = reader.until("res", lambda f: f.get("id") == 2)
                assert res["ok"] is True
                freed = reader.until(
                    "ownership",
                    lambda f: all(d["owner"] is None for d in f["devices"]))
                assert freed["devices"][0]["abnormal"] is None

                # 另一个持有者占着设备时, 手动连接被拒并带上持有者信息。
                daemon.ownership.claim(
                    "vr", ownership.EXCLUSIVE, [ownership.arm_device("fake", "fake")])
                ws.send_json({"t": "connect", "id": 3})
                refused = reader.until("res", lambda f: f.get("id") == 3)
                assert refused["ok"] is False
                assert refused["err"]["kind"] == "OwnershipConflict"
                assert refused["err"]["holder"]["owner"] == "vr"
                assert refused["err"]["device"]["id"] == "arm:fake"

                # 显式 takeover ⇒ 先释放原持有者, 再连上并归 manual。
                ws.send_json({"t": "connect", "id": 4, "takeover": True})
                accepted = reader.until("res", lambda f: f.get("id") == 4)
                assert accepted["ok"] is True
                assert released == ["release:vr:arm:fake"]
                reader.until(
                    "ownership",
                    lambda f: any(d["owner"] == "manual" for d in f["devices"]))

                # 全部释放后等待会话关闭, 避免影响后面的用例。
                ws.send_json({"t": "disconnect", "id": 5})
                reader.until("res", lambda f: f.get("id") == 5)
        assert _wait(lambda: not session.connected)
    finally:
        session.close()


def test_failed_manual_connect_releases_the_arm_lease() -> None:
    """异步握手失败 (没设备/打不开) ⇒ 这次连接占的租约不能泄漏。"""
    session = Session(port_finder=lambda: None, reconnect=False)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _Reader(ws)
                reader.until("ownership")
                ws.send_json({"t": "connect", "id": 1})
                assert reader.until("res", lambda f: f.get("id") == 1)["ok"] is True
                reader.until(
                    "ownership",
                    lambda f: any(d["owner"] == "manual" for d in f["devices"]))
                freed = reader.until(
                    "ownership",
                    lambda f: all(d["owner"] is None for d in f["devices"]))
                assert freed["devices"]
                assert freed["devices"][0]["abnormal"] is None
        assert session.arm_info()["status"] == "error"
    finally:
        session.close()


def test_connect_failure_racing_the_pending_flag_still_releases_the_lease(
        private_state_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """握手失败事件可能赶在 `_start_manual_arm_connect` 设 pending 之前到达。"""
    session = Session(port_finder=lambda: None, reconnect=False)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    daemon = app.state.daemon
    try:
        lease, already = daemon._acquire_manual_arm_lease(ARM, takeover=False)

        def connect_races(port=None, trace=None):
            session._broadcast({"t": "conn", "status": "error", "error": "boom"})
            return True

        monkeypatch.setattr(session, "connect", connect_races)
        assert daemon._start_manual_arm_connect(ARM, lease, already, None, None) is True
        assert daemon.ownership.owner_of(ARM.id) is None
        assert daemon._arm_connect_pending is False
    finally:
        session.close()


def test_disconnect_without_confirmed_closure_keeps_the_arm_lease() -> None:
    session = Session(fake=True, reconnect=False,
                      poll_period=0.02, state_push_interval=0.05)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _Reader(ws)
                reader.until("ownership")
                ws.send_json({"t": "connect", "id": 1})
                assert reader.until("res", lambda f: f.get("id") == 1)["ok"] is True
                reader.until(
                    "ownership",
                    lambda f: any(d["owner"] == "manual" for d in f["devices"]))
                assert _wait(lambda: session.connected)

                session.wait_link_closed = lambda timeout_s=3.0: False  # type: ignore[method-assign]
                ws.send_json({"t": "disconnect", "id": 2})
                res = reader.until("res", lambda f: f.get("id") == 2)
                assert res["ok"] is False
                assert "串口未在" in res["err"]["msg"]
        snap = app.state.daemon.ownership.snapshot()
        assert any(d["owner"] == "manual" for d in snap["devices"]), snap
    finally:
        session.close()


class _OwnershipFakeGripper:
    """够 `create_app` 握手与 `gripper.connect`/disconnect 用的夹爪替身。"""

    def __init__(self) -> None:
        import types

        self.status = "disconnected"
        self.config = types.SimpleNamespace(channel="can0", can_id=8)
        self.listeners = []
        self.wait_result = True
        self.fail_channel = None

    def add_listener(self, cb) -> None:
        self.listeners.append(cb)

    def conn_info(self) -> dict:
        return {"status": self.status, "channel": self.config.channel,
                "canId": self.config.can_id, "error": None}

    def connected(self) -> bool:
        return self.status == "connected"

    def state(self):
        return None

    def heartbeat(self) -> None:
        pass

    def wait_disconnected(self, timeout_s: float = 3.0) -> bool:
        if self.wait_result:
            self.status = "disconnected"
        return self.wait_result

    def emit_error(self) -> None:
        for cb in list(self.listeners):
            cb({"t": "gripper_conn", "status": "error", "error": "boom"})

    def execute(self, method: str, params: dict | None = None):
        params = params or {}
        if method == "gripper.connect":
            channel = params.get("channel")
            if self.status == "connected" and channel and channel != self.config.channel:
                raise ValueError("请先断开夹爪, 再修改通道/ID")
            if self.fail_channel and channel == self.fail_channel:
                raise ValueError("connect failed")
            if channel:
                self.config.channel = channel
            self.status = "connecting"
            return {"started": True}
        if method == "gripper.disconnect":
            self.status = "disconnected" if self.wait_result else self.status
            return {"stopped": True}
        return None


def test_failed_gripper_connect_keeps_the_other_grippers_lease() -> None:
    session = Session(port_finder=lambda: None)
    gripper = _OwnershipFakeGripper()
    app = create_app(session, gripper=gripper, version=VERSION,
                     repo_dist=Path("/nonexistent-ui"))
    daemon = app.state.daemon
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _Reader(ws)
                reader.until("ownership")
                ws.send_json({"t": "cmd", "id": 1, "m": "gripper.connect",
                              "p": {"channel": "can0"}})
                assert reader.until("res", lambda f: f.get("id") == 1)["ok"] is True
                reader.until("ownership", lambda f: any(
                    d["id"] == "gripper:can0:8" and d["owner"] == "manual"
                    for d in f["devices"]))
                # 异步握手成功 → 之后连上。
                gripper.status = "connected"
                for cb in gripper.listeners:
                    cb({"t": "gripper_conn", "status": "connected"})

                # 换通道的请求被会话拒绝: 不能把仍在用的 can0 租约一起放掉。
                ws.send_json({"t": "cmd", "id": 2, "m": "gripper.connect",
                              "p": {"channel": "can1"}})
                res = reader.until("res", lambda f: f.get("id") == 2)
                assert res["ok"] is False
                snap = daemon.ownership.snapshot()
                owners = {d["id"]: d["owner"] for d in snap["devices"]}
                assert owners.get("gripper:can0:8") == "manual", snap
                assert owners.get("gripper:can1:8") is None, snap
                assert gripper.status == "connected"
        assert daemon.ownership.owner_of("gripper:can0:8") == "manual"
    finally:
        session.close()


def test_gripper_async_connect_failure_releases_only_that_lease() -> None:
    session = Session(port_finder=lambda: None)
    gripper = _OwnershipFakeGripper()
    app = create_app(session, gripper=gripper, version=VERSION,
                     repo_dist=Path("/nonexistent-ui"))
    daemon = app.state.daemon
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _Reader(ws)
                reader.until("ownership")
                ws.send_json({"t": "cmd", "id": 1, "m": "gripper.connect",
                              "p": {"channel": "can0"}})
                assert reader.until("res", lambda f: f.get("id") == 1)["ok"] is True
                assert daemon.ownership.owner_of("gripper:can0:8") == "manual"
                gripper.emit_error()
                freed = reader.until(
                    "ownership",
                    lambda f: all(d["owner"] is None for d in f["devices"]))
                assert freed["devices"][0]["abnormal"] is None
        assert daemon.ownership.owner_of("gripper:can0:8") is None
    finally:
        session.close()


def test_gripper_disconnect_without_confirmed_close_keeps_the_lease() -> None:
    session = Session(port_finder=lambda: None)
    gripper = _OwnershipFakeGripper()
    app = create_app(session, gripper=gripper, version=VERSION,
                     repo_dist=Path("/nonexistent-ui"))
    daemon = app.state.daemon
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                reader = _Reader(ws)
                reader.until("ownership")
                ws.send_json({"t": "cmd", "id": 1, "m": "gripper.connect",
                              "p": {"channel": "can0"}})
                assert reader.until("res", lambda f: f.get("id") == 1)["ok"] is True
                gripper.status = "connected"
                for cb in gripper.listeners:
                    cb({"t": "gripper_conn", "status": "connected"})
                gripper.wait_result = False
                ws.send_json({"t": "cmd", "id": 2, "m": "gripper.disconnect", "p": {}})
                res = reader.until("res", lambda f: f.get("id") == 2)
                assert res["ok"] is False
                assert "夹爪未在" in res["err"]["msg"]
        assert daemon.ownership.owner_of("gripper:can0:8") == "manual"
    finally:
        session.close()


# ------------------------------------------------------------------ 多实例共享一台机器

def test_another_process_holding_a_device_blocks_claim_until_release(tmp_path: Path) -> None:
    from litearm_studio_daemon.device_locks import DeviceLocks

    reg1 = ownership.DeviceRegistry(guard=DeviceLocks(tmp_path))
    reg2 = ownership.DeviceRegistry(guard=DeviceLocks(tmp_path))
    lease = reg1.claim(ownership.MANUAL, ownership.EXCLUSIVE, [ARM, GRIPPER])
    for device in (ARM, GRIPPER):
        # 跨进程的持有者不能被 takeover 抢走: 本进程没有它的适配器可交棒。
        with pytest.raises(OwnershipConflict) as err:
            reg2.claim(ownership.MANUAL, ownership.EXCLUSIVE, [device], takeover=True)
        assert err.value.holder["owner"] == ownership.EXTERNAL
    reg1.release(lease)
    other = reg2.claim(ownership.MANUAL, ownership.EXCLUSIVE, [ARM, GRIPPER])
    assert reg2.owner_of(ARM.id) == ownership.MANUAL
    reg2.release(other)


def test_vr_takeover_releases_the_cross_process_lock(tmp_path: Path) -> None:
    from litearm_studio_daemon.device_locks import DeviceLocks

    reg1 = ownership.DeviceRegistry(guard=DeviceLocks(tmp_path))
    reg2 = ownership.DeviceRegistry(guard=DeviceLocks(tmp_path))
    reg1.register_adapter(_Adapter(ownership.MANUAL, "手动控制"))
    reg1.claim(ownership.MANUAL, ownership.EXCLUSIVE, [ARM])
    reg1.claim(ownership.VR, ownership.EXCLUSIVE, [ARM], takeover=True)
    # VR 是共享桥的全局预留; 交棒给它后别的实例仍可作为手动接管方申请。
    assert reg2.claim(ownership.MANUAL, ownership.EXCLUSIVE, [ARM]).owner == ownership.MANUAL


def test_auto_connect_skips_an_arm_held_by_another_instance(
        private_state_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from litearm_studio_daemon.device_locks import DeviceLocks

    monkeypatch.setattr(ports, "_pyserial_devices", lambda: [
        ("/dev/ttyACM0", ports.STM32_VID_PID, "AAA"),
        ("/dev/ttyACM1", ports.STM32_VID_PID, "BBB"),
    ])
    other = ownership.DeviceRegistry(
        guard=DeviceLocks(private_state_dir / "device-locks"))
    other.claim(ownership.MANUAL, ownership.EXCLUSIVE,
                [ownership.resolve_arm_device("/dev/ttyACM0")])
    session = Session(port_finder=lambda: "/dev/ttyACM0",
                      port_lister=lambda: ["/dev/ttyACM0", "/dev/ttyACM1"],
                      reconnect=False)
    calls: List[object] = []
    monkeypatch.setattr(session, "connect",
                        lambda port=None, trace=None: calls.append(port) or True)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    daemon = app.state.daemon
    try:
        assert daemon._claim_and_connect_arm(None, takeover=False, trace_id=None) is True
        assert calls == ["/dev/ttyACM1"]
        assert daemon.ownership.owner_of("arm:BBB") == ownership.MANUAL
        assert other.owner_of("arm:AAA") == ownership.MANUAL
    finally:
        session.close()


def test_auto_connect_refuses_when_every_arm_is_held_by_another_instance(
        private_state_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from litearm_studio_daemon.device_locks import DeviceLocks

    monkeypatch.setattr(ports, "_pyserial_devices", lambda: [
        ("/dev/ttyACM0", ports.STM32_VID_PID, "AAA"),
    ])
    other = ownership.DeviceRegistry(
        guard=DeviceLocks(private_state_dir / "device-locks"))
    other.claim(ownership.MANUAL, ownership.EXCLUSIVE,
                [ownership.resolve_arm_device("/dev/ttyACM0")])
    session = Session(port_finder=lambda: "/dev/ttyACM0",
                      port_lister=lambda: ["/dev/ttyACM0"], reconnect=False)
    calls: List[object] = []
    monkeypatch.setattr(session, "connect",
                        lambda port=None, trace=None: calls.append(port) or True)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    daemon = app.state.daemon
    try:
        with pytest.raises(OwnershipConflict) as err:
            daemon._claim_and_connect_arm(None, takeover=False, trace_id=None)
        assert err.value.holder["owner"] == ownership.EXTERNAL
        assert calls == []
        assert daemon.ownership.owner_of("arm:AAA") is None
    finally:
        session.close()


def test_auto_connect_skips_ports_without_a_serial(
        private_state_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from litearm_studio_daemon.device_locks import DeviceLocks

    monkeypatch.setattr(ports, "_pyserial_devices", lambda: [
        ("/dev/ttyACM0", ports.STM32_VID_PID, "AAA"),
        ("/dev/ttyUSB0", None, None),
        ("/dev/ttyACM1", ports.STM32_VID_PID, "BBB"),
    ])
    other = ownership.DeviceRegistry(
        guard=DeviceLocks(private_state_dir / "device-locks"))
    other.claim(ownership.MANUAL, ownership.EXCLUSIVE,
                [ownership.resolve_arm_device("/dev/ttyACM0")])
    session = Session(
        port_finder=lambda: "/dev/ttyACM0",
        port_lister=lambda: ["/dev/ttyACM0", "/dev/ttyUSB0", "/dev/ttyACM1"],
        reconnect=False)
    calls: List[object] = []
    monkeypatch.setattr(session, "connect",
                        lambda port=None, trace=None: calls.append(port) or True)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    daemon = app.state.daemon
    try:
        assert daemon._claim_and_connect_arm(None, takeover=False, trace_id=None) is True
        assert calls == ["/dev/ttyACM1"]
    finally:
        session.close()


def test_auto_connect_does_not_lock_a_stale_last_port(
        private_state_dir: Path, private_arm_port_record: Path,
        monkeypatch: pytest.MonkeyPatch) -> None:
    from litearm_studio_daemon.device_locks import DeviceLocks

    private_arm_port_record.write_text('{"lastPort": "/dev/ttyACM9"}',
                                       encoding="utf-8")
    monkeypatch.setattr(ports, "_pyserial_devices", lambda: [
        ("/dev/ttyACM0", ports.STM32_VID_PID, "AAA"),
    ])
    other = ownership.DeviceRegistry(
        guard=DeviceLocks(private_state_dir / "device-locks"))
    other.claim(ownership.MANUAL, ownership.EXCLUSIVE,
                [ownership.resolve_arm_device("/dev/ttyACM0")])
    session = Session(port_finder=lambda: "/dev/ttyACM0",
                      port_lister=lambda: ["/dev/ttyACM0"], reconnect=False)
    calls: List[object] = []
    monkeypatch.setattr(session, "connect",
                        lambda port=None, trace=None: calls.append(port) or True)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    daemon = app.state.daemon
    try:
        with pytest.raises(OwnershipConflict) as err:
            daemon._claim_and_connect_arm(None, takeover=False, trace_id=None)
        assert err.value.holder["owner"] == ownership.EXTERNAL
        assert calls == []
        assert daemon.ownership.owner_of("arm:port:/dev/ttyACM9") is None
    finally:
        session.close()


def test_release_cannot_drop_the_lock_of_a_concurrent_claim(
        private_state_dir: Path) -> None:
    from litearm_studio_daemon.device_locks import DeviceLocks

    guard = DeviceLocks(private_state_dir / "device-locks")
    entered = threading.Event()
    finish = threading.Event()
    original_release = guard.release

    def gated_release(device_id: str) -> None:
        entered.set()
        assert finish.wait(5)
        original_release(device_id)

    guard.release = gated_release  # type: ignore[method-assign]
    reg = ownership.DeviceRegistry(guard=guard)
    lease = reg.claim(ownership.MANUAL, ownership.EXCLUSIVE, [ARM])
    releaser = threading.Thread(target=reg.release, args=(lease,))
    releaser.start()
    assert entered.wait(5)
    claimed: List[ownership.Lease] = []
    claimer = threading.Thread(target=lambda: claimed.append(
        reg.claim(ownership.MANUAL, ownership.EXCLUSIVE, [ARM])))
    claimer.start()
    claimer.join(0.2)
    finish.set()
    releaser.join(5)
    claimer.join(5)
    assert len(claimed) == 1
    assert guard.held(ARM.id)
