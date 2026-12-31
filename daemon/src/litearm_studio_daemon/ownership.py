"""设备所有权与独占租约 —— 谁在用哪台设备, 以及怎么安全地交棒。

为什么需要它 (issue #334): Studio、VR 遥操与同构遥操合并成一个应用后, 三个操作
共用同一组设备 (机械臂 USB CDC、夹爪 CAN)、同一组端口和同一个进程树。三套栈的传输
协议完全不同, 没有统一的 Connection 可抽; 真正共用的是三件事:

* **设备是谁** (`Device`): 机械臂按 **USB 序列号**, 夹爪按 **CAN 通道 + CAN id**。
  `ttyACM0`/`ttyACM1` 会互换, 不能当身份;
* **现在归谁** (`Lease`): 每台设备同一时刻只有一个持有者; 冲突默认**拒绝**并告诉
  对方现在是谁在用 (`OwnershipConflict`); 只有操作员显式接管 (`takeover=True`) 才
  触发交棒;
* **怎么安全地交给下一个** (`OwnerAdapter.release`): 释放方先完成安全动作 (手动是
  失能 / 夹爪失能断开, 升级是现有的失能→进 DFU, 将来 VR/遥操各自复用 `_hand_arm_to_vr`
  与 `movej` 持位), 确认设备已关闭后, 接收方才能打开。

异常释放 (`release(..., abnormal=(reason, message))`): 持有者崩溃或升级失败且设备
状态不明时, 租约消失但设备留下 `abnormal` 标记 —— **上报, 不自动交给下一个**;
下一位持有者必须显式接管 (`takeover=True`) 才能清理标记并使用设备。

急停 / 失能**不经过**本模块: 它们走各会话现有的旁路, 任何时候都可达。
"""
from __future__ import annotations

import logging
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from . import ports as serial_ports
from .device_locks import DeviceLocks
from .errors import OwnershipConflict

log = logging.getLogger("litearm_studio_daemon.ownership")

ARM = "arm"
GRIPPER = "gripper"
EXCLUSIVE = "exclusive"

#: 持有者标识 —— 界面按它选文案, 是协议的一部分, 不要随手改名。
MANUAL = "manual"
VR = "vr"
TELEOP = "teleop"
UPGRADE = "upgrade"
#: Another Studio process holds the device (see `DeviceLocks`); never a local lease.
EXTERNAL = "external"

#: 交棒前等机械臂失能确认的上限 (秒) —— 与 VR Studio 的 `_hand_arm_to_vr` 同口径。
ARM_DISARM_TIMEOUT_S = 3.0
#: 等串口 / CAN 真正关闭 (独占锁松开) 的上限 (秒)。
CLOSE_TIMEOUT_S = 3.0

#: 读不到 USB 序列号时的机械臂身份前缀 (只有端口名, 不是稳定的跨进程锁身份)。
ARM_PORT_ID_PREFIX = "arm:port:"


def arm_device_id(serial: Optional[str], port: Optional[str] = None) -> str:
    """机械臂的身份 id: 有序列号用序列号, 读不到才退回端口名 (且带 `port:` 前缀)。"""
    stable = (serial or "").strip()
    if stable:
        return f"arm:{stable}"
    fallback = (port or "unknown").strip() or "unknown"
    return f"{ARM_PORT_ID_PREFIX}{fallback}"


def arm_device(serial: Optional[str], port: Optional[str] = None) -> "Device":
    stable = (serial or "").strip()
    if stable:
        return Device(arm_device_id(stable, port), ARM, stable, (port or None))
    fallback = (port or "unknown").strip() or "unknown"
    return Device(arm_device_id(None, fallback), ARM, fallback, (port or None))


def gripper_device_id(channel: str, can_id: int) -> str:
    return f"gripper:{channel}:{int(can_id)}"


def gripper_device(channel: str, can_id: int) -> "Device":
    cid = int(can_id)
    return Device(gripper_device_id(channel, cid), GRIPPER,
                  f"{channel} · 0x{cid:02X}", channel)


def resolve_arm_device(port: Optional[str], *, fake: bool = False) -> "Device":
    """把一个串口路径解析成稳定的机械臂身份 (`ports.serial_for_port` 查序列号)。"""
    target = (port or "").strip() or None
    if fake:
        return arm_device("fake", target or "fake")
    if target is None:
        return arm_device(None, None)
    return arm_device(serial_ports.serial_for_port(target), target)


@dataclass(frozen=True)
class Device:
    """一台设备的身份与展示信息。`id` 是唯一的键。"""

    id: str
    kind: str
    label: str
    address: Optional[str] = None

    def to_dict(self) -> dict:
        out: Dict[str, Any] = {"id": self.id, "kind": self.kind, "label": self.label}
        if self.address:
            out["address"] = self.address
        return out


@dataclass(frozen=True)
class Lease:
    """一次独占的持有记录。`id` 是释放时的凭据。"""

    id: str
    owner: str
    mode: str
    devices: Tuple[str, ...]
    since: float

    def to_dict(self) -> dict:
        return {"id": self.id, "owner": self.owner, "mode": self.mode,
                "devices": list(self.devices), "since": self.since}


@dataclass(frozen=True)
class Abnormal:
    """异常释放留下的标记 —— 必须显式接管才会清掉。"""

    reason: str
    message: str
    at: float

    def to_dict(self) -> dict:
        return {"reason": self.reason, "message": self.message, "at": self.at}


@dataclass
class _DeviceState:
    device: Device
    lease: Optional[Lease] = None
    abnormal: Optional[Abnormal] = None


class OwnerAdapter:
    """持有者适配器要实现的接口 (虚拟基类, 只为了类型与文档)。"""

    owner: str = ""
    label: str = ""

    def release(self, devices: Sequence[str]) -> None:  # pragma: no cover - 接口
        """完成安全动作并关闭设备, **返回时设备已可交给下一个持有者**。"""
        raise NotImplementedError

    def status(self) -> dict:  # pragma: no cover - 接口
        return {}


class ManualOwner(OwnerAdapter):
    """手动控制 —— 复用现有 `Session` 与 `GripperSession` 的断开语义。"""

    owner = MANUAL
    label = "手动控制"

    def __init__(self, session: Any, gripper: Any = None) -> None:
        self.session = session
        self.gripper = gripper

    def status(self) -> dict:
        out: Dict[str, Any] = {"arm": self.session.arm_info().get("status")}
        if self.gripper is not None:
            out["gripper"] = self.gripper.status
        return out

    def release(self, devices: Sequence[str]) -> None:
        for device in devices:
            if device.startswith(f"{ARM}:"):
                self.release_arm()
            elif device.startswith(f"{GRIPPER}:"):
                self.release_gripper()

    def release_arm(self) -> None:
        """交棒给下一个持有者: 失能并等确认 → 断开 → 等串口真正关闭。"""
        connected = bool(self.session.connected)
        status = (self.session.arm_info() or {}).get("status")
        if not connected and status == "upgrading":
            # 固件升级自己的既有路径 (失能 → 进 DFU → 关 CDC) 就是这次交棒;
            # 这里不能再 disconnect —— 那会把升级线程的会话作废。
            wait = getattr(self.session, "wait_link_closed", None)
            if wait is not None:
                wait(CLOSE_TIMEOUT_S)
            return
        if connected:
            try:
                self.session.execute("disable", {})
                deadline = time.monotonic() + ARM_DISARM_TIMEOUT_S
                while time.monotonic() < deadline:
                    doc = self.session.state() or {}
                    if not doc.get("enabled"):
                        break
                    time.sleep(0.05)
                else:
                    log.warning("交棒时机械臂在 %.0fs 内没有确认失能",
                                ARM_DISARM_TIMEOUT_S)
            except Exception:  # noqa: BLE001 - 交棒失败如实记录, 仍要断开释放串口
                log.warning("交棒前失能失败 (仍继续断开)", exc_info=True)
        self.session.disconnect()
        wait = getattr(self.session, "wait_link_closed", None)
        if wait is not None and not wait(CLOSE_TIMEOUT_S):
            # 没确认关闭就不能把设备交给下一个持有者 (新的打开者会撞上 flock)。
            raise RuntimeError(
                f"交棒失败: 机械臂串口未在 {CLOSE_TIMEOUT_S:.0f}s 内关闭")

    def release_gripper(self) -> None:
        """交棒前让夹爪失能并断开 (worker 的 disconnect 自带失能)。"""
        if self.gripper is None:
            return
        try:
            if self.gripper.status != "disconnected":
                self.gripper.execute("gripper.disconnect", {})
        except Exception:  # noqa: BLE001 - 同上: 记录后仍等关闭
            log.warning("交棒前断开夹爪失败 (仍继续)", exc_info=True)
        wait = getattr(self.gripper, "wait_disconnected", None)
        if wait is not None and not wait(CLOSE_TIMEOUT_S):
            raise RuntimeError(
                f"交棒失败: 夹爪未在 {CLOSE_TIMEOUT_S:.0f}s 内断开")


class UpgradeOwner(OwnerAdapter):
    """DFU / OTA 升级 —— 沿用现有失能→进 bootloader 的交棒路径。"""

    owner = UPGRADE
    label = "固件升级"

    def __init__(self, session: Any) -> None:
        self.session = session

    def status(self) -> dict:
        running = getattr(self.session, "firmware_running", None)
        return {"running": bool(running()) if callable(running) else False}

    def release(self, devices: Sequence[str]) -> None:
        del devices
        abort = getattr(self.session, "abort_upgrade_and_disconnect", None)
        if abort is not None:
            abort()
            return
        self.session.disconnect()
        wait = getattr(self.session, "wait_link_closed", None)
        if wait is not None and not wait(CLOSE_TIMEOUT_S):
            raise RuntimeError(
                f"交棒失败: 升级会话未在 {CLOSE_TIMEOUT_S:.0f}s 内关闭串口")


class VrOwner(OwnerAdapter):
    """VR 遥操作 —— daemon 代表 `litearm-vr-bridge` 持有租约。

    交棒进 VR 的方向（手动 → VR）由 `ManualOwner.release_arm` 完成：失能并等确认 →
    断开 → 等串口关闭，等价于 VR Studio 的 `_hand_arm_to_vr`。
    把设备从 VR 收回来时按设计文档的次序：**先 `vr.teleop_stop`**（桥关转发并
    latch 持位），再让桥 / follow 释放它占用的串口与 CAN（`release_devices`，由 #293
    注入桥的停止与"等串口关闭"动作）。顺序不能反：先放串口的话，桥还在往同一条
    链路写帧。

    `stop_teleop` / `release_devices` 注入是为了在 VR 栈移植前就能用替身测试，也
    便于 #293 把桥的 RPC 适配进来。
    """

    owner = VR
    label = "VR 遥操作"

    def __init__(self, *,
                 stop_teleop: Callable[[], Any],
                 release_devices: Optional[Callable[[Sequence[str]], Any]] = None,
                 status: Optional[Callable[[], dict]] = None) -> None:
        self._stop_teleop = stop_teleop
        self._release_devices = release_devices
        self._status = status

    def status(self) -> dict:
        return dict(self._status()) if self._status is not None else {}

    def release(self, devices: Sequence[str]) -> None:
        # 收回前先 vr.teleop_stop：桥停止转发并让 follow 就地持位。
        self._stop_teleop()
        if self._release_devices is not None:
            closed = self._release_devices(list(devices))
            if closed is False:
                raise RuntimeError("交棒失败: VR 桥未确认释放设备")


class TeleopOwner(OwnerAdapter):
    """同构遥操 —— daemon 监督主/从 worker 子进程持有租约 (#294)。

    释放顺序 (设计文档 §3): **停遥操并 `movej` 持位 → 关 zenoh → 关串口 → 等进程退出**。
    每一步对主/从臂 worker 与夹爪 worker 分别做, 且必须整步完成再进入下一步:

    * `stop_teleop()` —— 停止发布/跟随;
    * `hold_position()` (仅臂 worker) —— `movej` 回到当前位姿持住; 只停、`park()`
      或等 watchdog 都会让从臂下垂, 所以**绝不**改成 disable;
    * `close_link()` —— 关 zenoh 链路 (不关会让进程退出时挂住);
    * `close_serial()` —— 关 CDC / CAN;
    * `wait_exit(timeout_s)` —— 等 worker 进程真正退出; 超时则拒绝交棒 (抛错, 原租约
      保留) —— 不能让下一个持有者去抢一个还没退出的进程握着的设备。
    """

    owner = TELEOP
    label = "同构遥操作"

    def __init__(self, arm_workers: Sequence[Any] = (),
                 gripper_workers: Sequence[Any] = (),
                 *, wait_timeout_s: float = CLOSE_TIMEOUT_S) -> None:
        self._arms = list(arm_workers)
        self._grips = list(gripper_workers)
        self._wait_timeout_s = float(wait_timeout_s)

    def status(self) -> dict:
        return {"armWorkers": len(self._arms), "gripperWorkers": len(self._grips)}

    def release(self, devices: Sequence[str]) -> None:
        del devices
        for worker in self._arms:
            worker.stop_teleop()
        for worker in self._grips:
            worker.stop_teleop()
        for worker in self._arms:
            worker.hold_position()
        for worker in self._arms:
            worker.close_link()
        for worker in self._grips:
            worker.close_link()
        for worker in self._arms:
            worker.close_serial()
        for worker in self._grips:
            worker.close_serial()
        alive: List[str] = []
        for worker in [*self._arms, *self._grips]:
            if not worker.wait_exit(self._wait_timeout_s):
                alive.append(str(getattr(worker, "name", type(worker).__name__)))
        if alive:
            raise RuntimeError(
                f"遥操 worker 未在 {self._wait_timeout_s:.0f}s 内退出: {', '.join(alive)}")


class DeviceRegistry:
    """设备注册表 —— 设备身份、独占租约与交棒都在这一把锁里定序。"""

    def __init__(self, *, guard: Optional[DeviceLocks] = None) -> None:
        #: 串行化 claim (含交棒 —— 交棒是阻塞的, 不能在 `_lock` 里做, 否则状态
        #: 快照会被关设备的几秒钟卡住)。
        self._claims_lock = threading.Lock()
        self._lock = threading.RLock()
        #: Cross-process half of exclusivity; None = this process only (tests).
        self._guard = guard
        self._states: Dict[str, _DeviceState] = {}
        self._adapters: Dict[str, OwnerAdapter] = {}
        self._listeners: List[Callable[[dict], None]] = []
        self._revision = 0

    # ------------------------------------------------------------------ 适配器/监听
    def register_adapter(self, adapter: OwnerAdapter) -> None:
        with self._lock:
            self._adapters[adapter.owner] = adapter

    def adapter(self, owner: str) -> Optional[OwnerAdapter]:
        with self._lock:
            return self._adapters.get(owner)

    def add_listener(self, cb: Callable[[dict], None]) -> None:
        with self._lock:
            if cb not in self._listeners:
                self._listeners.append(cb)

    def remove_listener(self, cb: Callable[[dict], None]) -> None:
        with self._lock:
            try:
                self._listeners.remove(cb)
            except ValueError:
                pass

    def _notify(self, snapshot: dict) -> None:
        with self._lock:
            listeners = list(self._listeners)
        for cb in listeners:
            try:
                cb(snapshot)
            except Exception:  # noqa: BLE001 - 一个坏监听器不许带走所有权变更
                log.warning("所有权监听器抛出异常 (已忽略)", exc_info=True)

    # ------------------------------------------------------------------ 查询
    def owner_of(self, device_id: str) -> Optional[str]:
        with self._lock:
            state = self._states.get(device_id)
            if state is None or state.lease is None:
                return None
            return state.lease.owner

    def lease_for(self, device_id: str) -> Optional[Lease]:
        with self._lock:
            state = self._states.get(device_id)
            return state.lease if state is not None else None

    def snapshot(self) -> dict:
        """`ownership` 帧的负载 (不含 `t`)。"""
        with self._lock:
            return self._snapshot_locked()

    def _snapshot_locked(self) -> dict:
        devices: List[dict] = []
        for state in sorted(self._states.values(),
                            key=lambda s: (s.device.kind, s.device.id)):
            lease = state.lease
            entry: Dict[str, Any] = {**state.device.to_dict(),
                                     "owner": lease.owner if lease else None,
                                     "mode": lease.mode if lease else None,
                                     "since": (lease.since if lease else
                                               (state.abnormal.at if state.abnormal else None)),
                                     "abnormal": state.abnormal.to_dict() if state.abnormal else None}
            if lease is not None:
                adapter = self._adapters.get(lease.owner)
                entry["ownerLabel"] = adapter.label if adapter is not None else lease.owner
            devices.append(entry)
        return {"devices": devices, "revision": self._revision}

    def _holder_dict_locked(self, state: _DeviceState) -> dict:
        lease = state.lease
        if lease is not None:
            adapter = self._adapters.get(lease.owner)
            return {"owner": lease.owner,
                    "label": adapter.label if adapter is not None else lease.owner,
                    "mode": lease.mode, "since": lease.since,
                    "abnormal": state.abnormal.to_dict() if state.abnormal else None}
        if state.abnormal is not None:
            return {"owner": None, "label": None, "mode": None,
                    "since": state.abnormal.at, "abnormal": state.abnormal.to_dict()}
        return {"owner": None, "label": None, "mode": None, "since": None,
                "abnormal": None}

    def _conflict_locked(self, device: Device, state: _DeviceState,
                         requested: str) -> OwnershipConflict:
        holder = self._holder_dict_locked(state)
        if state.lease is None and state.abnormal is not None:
            reason = "abnormal_release"
            message = (f"设备 {device.label} 上次是异常释放的 "
                       f"({state.abnormal.message or state.abnormal.reason}) —— "
                       f"{requested} 需要显式接管")
        else:
            reason = "in_use"
            who = holder.get("label") or holder.get("owner") or "其它操作"
            message = f"设备 {device.label} 正由{who}占用 —— 需要显式接管"
        return OwnershipConflict(reason, message,
                                 device=device.to_dict(), holder=holder)

    # ------------------------------------------------------------------ 租约
    def _external_conflict(self, device: Device) -> OwnershipConflict:
        message = (f"设备 {device.label} 正由另一个 LiteArm Studio 实例占用 —— "
                   "请先在那个窗口断开它，或改用另一台设备")
        message_en = (f"Device {device.label} is in use by another LiteArm Studio "
                      "instance — disconnect it in that window or use another device")
        return OwnershipConflict(
            "in_use", message, device=device.to_dict(),
            holder={"owner": EXTERNAL, "label": "另一个 LiteArm Studio 实例",
                    "mode": None, "since": None, "abnormal": None},
            message_en=message_en)

    def claim(self, owner: str, mode: str, devices: Sequence[Device], *,
              takeover: bool = False,
              check_deadline: Optional[Callable[[], None]] = None) -> Lease:
        """为 `owner` 申请 `devices` 的独占租约。

        冲突时默认抛 `OwnershipConflict` (带当前持有者); `takeover=True` 时先调用
        原持有者适配器的 `release(devices)` (有序交棒), 返回后才把租约交给新持有者。
        同一持有者重复申请自己已持有的设备是幂等的 (返回已有租约)。
        另一个 Studio 进程持有设备时不交棒 (跨进程锁拿不到), 直接拒绝。
        """
        devs = list(devices)
        if not devs:
            raise ValueError("claim 至少需要一台设备")
        guard = self._guard
        # VR 是共享桥的全局预留, 每个实例都会本地登记一份, 不占跨进程锁。
        guarded = guard is not None and owner != VR
        with self._claims_lock:
            newly: List[str] = []
            try:
                while True:
                    holders: List[Tuple[Device, Lease]] = []
                    with self._lock:
                        # A queued request can expire before it gets the registry locks.
                        if check_deadline is not None:
                            check_deadline()
                        if guarded:
                            # Under the same `_lock` as release(): a lease being
                            # released cannot make us reuse its closed guard fd.
                            for dev in devs:
                                if guard.held(dev.id):
                                    continue
                                if not guard.acquire(dev.id):
                                    raise self._external_conflict(dev)
                                newly.append(dev.id)
                        conflict: Optional[Tuple[Device, _DeviceState]] = None
                        for dev in devs:
                            state = self._states.get(dev.id)
                            if state is None:
                                continue
                            if state.lease is not None and state.lease.owner != owner:
                                conflict = (dev, state)
                                break
                            if state.lease is None and state.abnormal is not None:
                                conflict = (dev, state)
                                break
                        if conflict is None:
                            break
                        if not takeover:
                            raise self._conflict_locked(conflict[0], conflict[1], owner)
                        # 收集所有冲突的持有者, 在锁外逐个交棒。
                        for dev in devs:
                            state = self._states.get(dev.id)
                            if (state is not None and state.lease is not None
                                    and state.lease.owner != owner):
                                holders.append((dev, state.lease))
                    for dev, lease in holders:
                        adapter = self.adapter(lease.owner)
                        if adapter is None:
                            with self._lock:
                                state = self._states.get(dev.id)
                            raise OwnershipConflict(
                                "in_use",
                                f"设备 {dev.label} 由未知持有者 {lease.owner} 占用, 无法交棒",
                                device=dev.to_dict(),
                                holder={"owner": lease.owner, "label": lease.owner,
                                        "mode": lease.mode, "since": lease.since,
                                        "abnormal": None})
                        log.info("交棒: %s 释放 %s → %s", lease.owner, dev.id, owner)
                        adapter.release([dev.id])
                    # 交棒完成: 清掉原租约与异常标记, 再回到循环顶复查。
                    changed = False
                    with self._lock:
                        for dev, lease in holders:
                            state = self._states.get(dev.id)
                            if state is not None and state.lease is lease:
                                state.lease = None
                                changed = True
                        for dev in devs:
                            state = self._states.get(dev.id)
                            if state is not None and state.abnormal is not None:
                                state.abnormal = None
                                changed = True
                        if changed:
                            self._revision += 1
                            snapshot = self._snapshot_locked()
                        else:
                            snapshot = None
                    if snapshot is not None:
                        self._notify(snapshot)
                with self._lock:
                    existing = []
                    for dev in devs:
                        state = self._states.get(dev.id)
                        if state is not None and state.lease is not None:
                            existing.append(state.lease)
                    if existing and (len(existing) == len(devs)
                                     and len({lease.id for lease in existing}) == 1):
                        lease = existing[0]
                        # 刷新设备展示信息 (例如同一个序列号换了端口名)。
                        for dev in devs:
                            state = self._states[dev.id]
                            state.device = dev
                        return lease
                    lease = Lease(uuid.uuid4().hex, owner, mode,
                                  tuple(dev.id for dev in devs), time.time())
                    for dev in devs:
                        state = self._states.get(dev.id)
                        if state is None:
                            state = _DeviceState(dev)
                            self._states[dev.id] = state
                        else:
                            state.device = dev
                        state.lease = lease
                        state.abnormal = None
                    if guard is not None and not guarded:
                        for dev in devs:
                            guard.release(dev.id)
                    self._revision += 1
                    snapshot = self._snapshot_locked()
                self._notify(snapshot)
                return lease
            except BaseException:
                for device_id in newly:
                    guard.release(device_id)
                raise

    def release(self, lease: Lease, *,
                abnormal: Optional[Tuple[str, str]] = None) -> bool:
        """释放租约。`abnormal=(reason, message)` 时留下异常释放标记。"""
        changed = False
        released: List[str] = []
        with self._lock:
            for device_id in lease.devices:
                state = self._states.get(device_id)
                if state is None or state.lease is None or state.lease.id != lease.id:
                    continue
                state.lease = None
                released.append(device_id)
                if abnormal is not None:
                    reason, message = abnormal
                    state.abnormal = Abnormal(str(reason), str(message), time.time())
                    log.warning("设备异常释放: %s (%s: %s)",
                                device_id, reason, message)
                changed = True
            if changed:
                if self._guard is not None:
                    # Under `_lock`: claim() checks `guard.held` under the same
                    # lock, so a concurrent re-claim cannot skip a released fd.
                    for device_id in released:
                        self._guard.release(device_id)
                self._revision += 1
                snapshot = self._snapshot_locked()
        if changed:
            self._notify(snapshot)
        return changed

    def release_owner(self, owner: str, *, kind: Optional[str] = None) -> bool:
        """释放 `owner` 名下的全部 (或某一类) 租约 —— 正常断开 / 升级回交时用。"""
        leases: List[Lease] = []
        with self._lock:
            seen: set = set()
            for state in self._states.values():
                lease = state.lease
                if lease is None or lease.owner != owner:
                    continue
                if kind is not None and state.device.kind != kind:
                    continue
                if lease.id not in seen:
                    seen.add(lease.id)
                    leases.append(lease)
        changed = False
        for lease in leases:
            changed = self.release(lease) or changed
        return changed
