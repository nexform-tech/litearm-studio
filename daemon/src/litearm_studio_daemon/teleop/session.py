"""Daemon-side supervisor for the vendored isomorphic teleop workers (issue #294).

Each active side is one child process running ``worker.py`` (the vendored reference
``ArmWorker`` / ``GripWorker``), so the child's vendored SDK copies never touch the
daemon's own. This module owns process lifetime, the device leases (via
``ownership.DeviceRegistry``), state aggregation for the WebSocket, and the ordered
release required by ``ownership.TeleopOwner``.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from .. import netports, obs, ownership
from ..errors import OwnershipConflict

log = logging.getLogger("litearm_studio_daemon.teleop")

ROLE_MASTER = "master"
ROLE_SLAVE = "slave"

#: Gripper default CAN id (matches the gripper session default and litegrip factory).
GRIPPER_CAN_ID = 0x08


class TeleopError(RuntimeError):
    """A teleop start/stop failed with an operator-readable message."""


def _package_root() -> str:
    # .../daemon/src/litearm_studio_daemon/teleop/session.py -> .../daemon/src
    return str(Path(__file__).resolve().parents[2])


def _worker_command(kind: str, device: str, fake: bool) -> List[str]:
    args = ["--teleop-worker", "--kind", kind, "--device", device]
    if fake:
        args.append("--fake")
    if getattr(sys, "frozen", False):
        return [sys.executable, *args]
    return [sys.executable, "-u", "-m", "litearm_studio_daemon", *args]


def _worker_env() -> Dict[str, str]:
    env = dict(os.environ)
    root = _package_root()
    if not getattr(sys, "frozen", False):
        current = env.get("PYTHONPATH", "")
        parts = [p for p in current.split(os.pathsep) if p]
        if root not in parts:
            env["PYTHONPATH"] = os.pathsep.join([root, *parts])
    env["PYTHONUNBUFFERED"] = "1"
    return env


class WorkerProcess:
    """A supervised teleop worker child process + its IPC proxy.

    Implements the five-step release interface ``ownership.TeleopOwner`` expects
    (``stop_teleop`` / ``hold_position`` / ``close_link`` / ``close_serial`` /
    ``wait_exit``) on top of JSON lines over stdin/stdout.
    """

    def __init__(self, name: str, kind: str, device: str, *, fake: bool,
                 on_state: Callable[["WorkerProcess"], None],
                 on_log: Callable[["WorkerProcess", str, str], None],
                 on_exit: Callable[["WorkerProcess"], None]) -> None:
        self.name = name
        self.kind = kind
        self.device = device
        self.fake = bool(fake)
        self._on_state = on_state
        self._on_log = on_log
        self._on_exit = on_exit
        self._proc: Optional[subprocess.Popen] = None
        self._write_lock = threading.Lock()
        self._lock = threading.RLock()
        self._next_id = 1
        self._replies: Dict[int, "tuple[threading.Event, list]"] = {}
        self._state: Dict[str, Any] = {}
        self.expected_exit = False
        self.exited = False

    # -- lifecycle -----------------------------------------------------------
    def start(self) -> None:
        self._proc = subprocess.Popen(
            _worker_command(self.kind, self.device, self.fake),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
            env=_worker_env(),
        )
        threading.Thread(target=self._read_stdout, name=f"teleop-out-{self.name}",
                         daemon=True).start()
        threading.Thread(target=self._read_stderr, name=f"teleop-err-{self.name}",
                         daemon=True).start()

    def alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    @property
    def state(self) -> Dict[str, Any]:
        with self._lock:
            return dict(self._state)

    def update_state(self, state: Dict[str, Any]) -> None:
        with self._lock:
            self._state = dict(state)

    def _read_stdout(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                self._on_log(self, "WARN", f"无法解析 worker 输出: {line[:160]}")
                continue
            kind = msg.get("type")
            if kind == "state":
                state = msg.get("state")
                if isinstance(state, dict):
                    self.update_state(state)
                    self._on_state(self)
            elif kind == "log":
                self._on_log(self, str(msg.get("level") or "INFO"),
                             str(msg.get("text") or ""))
            elif kind == "reply":
                mid = msg.get("id")
                entry = self._replies.pop(mid, None)
                if entry is not None:
                    entry[1].append(msg)
                    entry[0].set()
        self._handle_eof()

    def _read_stderr(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        for line in proc.stderr:
            text = line.strip()
            if text:
                self._on_log(self, "WARN", text)

    def _handle_eof(self) -> None:
        proc = self._proc
        code = None
        if proc is not None:
            try:
                code = proc.wait(timeout=1.0)
            except Exception:  # noqa: BLE001
                code = proc.poll()
        with self._lock:
            self.exited = True
            replies = list(self._replies.values())
            self._replies.clear()
        for event, box in replies:
            box.append({"ok": False, "error": "worker 进程已退出"})
            event.set()
        if not self.expected_exit:
            self._on_exit(self)
        del code

    def send(self, cmd: str, *, timeout: float = 10.0, **params: Any) -> Dict[str, Any]:
        proc = self._proc
        if proc is None or proc.poll() is not None or proc.stdin is None:
            raise TeleopError(f"{self.name} 进程未在运行")
        event = threading.Event()
        box: list = []
        with self._lock:
            mid = self._next_id
            self._next_id += 1
            self._replies[mid] = (event, box)
        line = json.dumps({"id": mid, "cmd": cmd, **params}, ensure_ascii=False)
        try:
            with self._write_lock:
                proc.stdin.write(line + "\n")
                proc.stdin.flush()
        except (BrokenPipeError, OSError) as exc:
            with self._lock:
                self._replies.pop(mid, None)
            raise TeleopError(f"{self.name} 写入失败: {exc}") from exc
        if not event.wait(timeout):
            with self._lock:
                self._replies.pop(mid, None)
            raise TeleopError(f"{self.name} 的 {cmd} 超过 {timeout:.0f}s 未应答")
        reply = box[0] if box else {"ok": False, "error": "没有应答"}
        if not reply.get("ok"):
            raise TeleopError(str(reply.get("error") or f"{self.name} {cmd} 失败"))
        return reply

    # -- ownership.TeleopOwner interface ------------------------------------
    def stop_teleop(self) -> None:
        if not self.alive():
            return
        try:
            self.send("stop_teleop", timeout=40.0)
        except TeleopError as exc:
            self._on_log(self, "WARN", f"{self.name} 停止遥操: {exc}")

    def hold_position(self) -> None:
        if not self.alive():
            return
        try:
            self.send("hold_position", timeout=10.0)
        except TeleopError as exc:
            self._on_log(self, "WARN", f"{self.name} 持位等待: {exc}")

    def close_link(self) -> None:
        if not self.alive():
            return
        try:
            self.send("close_link", timeout=5.0)
        except TeleopError as exc:
            self._on_log(self, "WARN", f"{self.name} 关闭链路: {exc}")

    def close_serial(self) -> None:
        if not self.alive():
            return
        try:
            self.send("close_serial", timeout=15.0)
        except TeleopError as exc:
            self._on_log(self, "WARN", f"{self.name} 关闭设备: {exc}")

    def wait_exit(self, timeout: float = 3.0) -> bool:
        proc = self._proc
        if proc is None:
            return True
        try:
            proc.wait(timeout=max(0.0, float(timeout)))
        except subprocess.TimeoutExpired:
            return False
        return True

    def mark_expected(self) -> None:
        with self._lock:
            self.expected_exit = True

    def terminate(self, reason: str = "stopping") -> None:
        proc = self._proc
        if proc is None:
            return
        self.mark_expected()
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3.0)
            except Exception:  # noqa: BLE001
                try:
                    proc.kill()
                except Exception:  # noqa: BLE001
                    pass
                try:
                    proc.wait(timeout=1.0)
                except Exception:  # noqa: BLE001
                    pass
        if proc.stdin is not None:
            try:
                proc.stdin.close()
            except Exception:  # noqa: BLE001
                pass
        del reason

    def emergency_stop(self) -> str:
        """Emergency stop bypassing the worker queue; returns an error text or ''."""
        if not self.alive():
            return "未连接"
        try:
            self.send("emergency_stop", timeout=5.0)
            return ""
        except TeleopError as exc:
            return str(exc)

    def arm_action(self, action: str) -> None:
        self.send(action, timeout=5.0)


class TeleopSession:
    """Owns the leader/follower arm and gripper worker processes for Studio."""

    def __init__(self, *, registry: ownership.DeviceRegistry,
                 net_ports: netports.PortRegistry, fake: bool,
                 on_event: Callable[[dict], None],
                 on_obs: Optional[Callable[[str, str, Optional[str], Optional[str], dict], None]] = None
                 ) -> None:
        self.registry = registry
        self.net_ports = net_ports
        self.fake = bool(fake)
        self._on_event = on_event
        self._on_obs = on_obs
        self._lock = threading.RLock()
        self._arms: Dict[str, WorkerProcess] = {}
        self._grips: Dict[str, WorkerProcess] = {}
        self._arm_lease: Optional[ownership.Lease] = None
        self._grip_lease: Optional[ownership.Lease] = None
        self._arm_error: Optional[str] = None
        self._grip_error: Optional[str] = None
        self._logs: List[dict] = []
        self._closed = False
        self._dirty = True
        self._state_stop = threading.Event()
        self._state_thread = threading.Thread(target=self._state_loop,
                                              name="teleop-state", daemon=True)
        self._state_thread.start()

    # -- events / state ------------------------------------------------------
    def _obs(self, event: str, body: str, *, level: Optional[str] = None,
             worker: Optional[str] = None, extra: Optional[dict] = None) -> None:
        fields: Dict[str, Any] = {}
        if worker:
            fields["worker"] = worker
        if extra:
            fields.update(extra)
        if self._on_obs is not None:
            try:
                self._on_obs(event, body, level, worker, fields)
            except Exception:  # noqa: BLE001
                log.debug("teleop obs hook failed", exc_info=True)

    def arm_running(self) -> bool:
        with self._lock:
            return bool(self._arms)

    def gripper_running(self) -> bool:
        with self._lock:
            return bool(self._grips)

    def _emit_log(self, worker: str, level: str, text: str) -> None:
        entry = {"t": "teleop_log", "worker": worker, "level": level, "text": text,
                 "ts": time.time()}
        with self._lock:
            self._logs.append(entry)
            if len(self._logs) > 200:
                del self._logs[:-200]
        sev = level.upper()
        self._obs("teleop.log", text, level=sev, worker=worker)
        self._mark_dirty()
        self._on_event(entry)

    def _worker_state(self, role: str, workers: Dict[str, WorkerProcess]) -> Optional[dict]:
        proxy = workers.get(role)
        if proxy is None:
            return None
        state = proxy.state
        return state if state else None

    def status(self) -> dict:
        with self._lock:
            arms = dict(self._arms)
            grips = dict(self._grips)
            arm_error, grip_error = self._arm_error, self._grip_error
            logs = list(self._logs)
        return {
            "t": "teleop_state",
            "fake": self.fake,
            "arm": {
                "active": bool(arms),
                "master": self._worker_state(ROLE_MASTER, arms),
                "slave": self._worker_state(ROLE_SLAVE, arms),
                "error": arm_error,
            },
            "gripper": {
                "active": bool(grips),
                "master": self._worker_state(ROLE_MASTER, grips),
                "slave": self._worker_state(ROLE_SLAVE, grips),
                "error": grip_error,
            },
            "ports": {
                "arm": self.net_ports.get(netports.ROLE_TELEOP_ARM),
                "gripper": self.net_ports.get(netports.ROLE_TELEOP_GRIPPER),
            },
            "logs": logs[-50:],
        }

    def _mark_dirty(self) -> None:
        with self._lock:
            self._dirty = True

    def _emit_state_now(self) -> None:
        try:
            self._on_event(self.status())
        except Exception:  # noqa: BLE001
            log.debug("teleop state emit failed", exc_info=True)

    def _state_loop(self) -> None:
        while not self._state_stop.is_set():
            self._state_stop.wait(0.1)
            with self._lock:
                dirty, self._dirty = self._dirty, False
            if dirty:
                self._emit_state_now()

    # -- worker callbacks ----------------------------------------------------
    def _on_worker_state(self, _proxy: WorkerProcess) -> None:
        self._mark_dirty()

    def _on_worker_log(self, proxy: WorkerProcess, level: str, text: str) -> None:
        self._emit_log(proxy.name, level, text)

    def _on_worker_exit(self, proxy: WorkerProcess) -> None:
        if self._closed:
            return
        threading.Thread(target=self._handle_crash, args=(proxy,),
                         name="teleop-crash", daemon=True).start()

    def _handle_crash(self, proxy: WorkerProcess) -> None:
        if self._closed or proxy.expected_exit:
            return
        kind = "arm" if proxy.kind == "arm" else "gripper"
        msg = f"{proxy.name} 进程意外退出"
        self._obs("teleop.crashed", msg, level="ERROR", worker=proxy.name,
                  extra={"scope": kind})
        self._emit_log(proxy.name, "ERROR", msg)
        with self._lock:
            if kind == "arm":
                self._arm_error = msg
                lease, self._arm_lease = self._arm_lease, None
                workers = list(self._arms.values())
            else:
                self._grip_error = msg
                lease, self._grip_lease = self._grip_lease, None
                workers = list(self._grips.values())
        for other in workers:
            if other is not proxy:
                other.terminate("crash")
        with self._lock:
            if kind == "arm":
                self._arms.clear()
            else:
                self._grips.clear()
        if lease is not None:
            self.registry.release(lease, abnormal=("crash", msg))
        self._refresh_owner_adapter()
        self._mark_dirty()
        self._emit_state_now()

    def _refresh_owner_adapter(self) -> None:
        with self._lock:
            arms = list(self._arms.values())
            grips = list(self._grips.values())
        # 空的 worker 列表也要登记：只接管未启动时租约归 teleop，别的持有者接管时
        # 仍要能找到适配器完成交棒（空 TeleopOwner 的释放是空操作）。
        self.registry.register_adapter(ownership.TeleopOwner(arms, grips))

    # -- helpers -------------------------------------------------------------
    def _port(self, role: str) -> int:
        return int(self.net_ports.check(role))

    def _spawn(self, name: str, kind: str, device: str) -> WorkerProcess:
        proxy = WorkerProcess(
            name, kind, device, fake=self.fake,
            on_state=self._on_worker_state,
            on_log=self._on_worker_log,
            on_exit=self._on_worker_exit,
        )
        proxy.start()
        return proxy

    def _wait_connected(self, proxy: WorkerProcess, timeout: float = 12.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = proxy.state
            if state.get("connected") is True:
                return
            err = state.get("error")
            if isinstance(err, str) and err:
                raise TeleopError(f"{proxy.name} 连接失败: {err}")
            if not proxy.alive():
                raise TeleopError(f"{proxy.name} 进程已退出")
            time.sleep(0.05)
        raise TeleopError(f"{proxy.name} 在 {timeout:.0f}s 内没有连接上设备")

    def _wait_teleop_active(self, proxy: WorkerProcess, timeout: float = 5.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = proxy.state
            if state.get("teleop_active") is True:
                return
            err = state.get("error")
            if isinstance(err, str) and err:
                raise TeleopError(f"{proxy.name} 启动遥操失败: {err}")
            if not proxy.alive():
                raise TeleopError(f"{proxy.name} 进程已退出")
            time.sleep(0.05)
        raise TeleopError(f"{proxy.name} 遥操未在 {timeout:.0f}s 内启动")

    def _cleanup_failed_start(self, proxies: List[WorkerProcess], lease: Optional[ownership.Lease],
                              kind: str) -> None:
        for proxy in proxies:
            proxy.terminate("start-failed")
        if lease is not None:
            self.registry.release(lease)
        with self._lock:
            if kind == "arm":
                self._arm_lease = None
                self._arms.clear()
            else:
                self._grip_lease = None
                self._grips.clear()
        self._refresh_owner_adapter()
        self._mark_dirty()

    def _arm_devices(self, leader_port: str, follower_port: str) -> List[ownership.Device]:
        if self.fake:
            return [ownership.arm_device("fake", "fake")]
        devices: List[ownership.Device] = []
        seen = set()
        for port in (leader_port, follower_port):
            if port:
                dev = ownership.resolve_arm_device(port)
                if dev.id not in seen:
                    seen.add(dev.id)
                    devices.append(dev)
        return devices

    def _grip_devices(self, leader_channel: str, follower_channel: str) -> List[ownership.Device]:
        devices: List[ownership.Device] = []
        seen = set()
        for channel in (leader_channel, follower_channel):
            if channel:
                dev = ownership.gripper_device(channel, GRIPPER_CAN_ID)
                if dev.id not in seen:
                    seen.add(dev.id)
                    devices.append(dev)
        return devices

    def _arm_ports(self, params: Dict[str, Any]) -> "tuple[str, str]":
        leader_port = str(params.get("leaderPort") or "").strip()
        follower_port = str(params.get("followerPort") or "").strip()
        if self.fake:
            if not leader_port and not follower_port:
                leader_port, follower_port = "fake-leader", "fake-follower"
        elif not leader_port and not follower_port:
            raise TeleopError("至少为主臂或从臂选择一个 CDC 串口")
        if leader_port and follower_port and leader_port == follower_port:
            raise TeleopError("主臂与从臂不能使用同一个 CDC 串口")
        return leader_port, follower_port

    def _grip_channels(self, params: Dict[str, Any]) -> "tuple[str, str]":
        leader = str(params.get("leaderChannel") or "").strip()
        follower = str(params.get("followerChannel") or "").strip()
        if self.fake:
            if not leader and not follower:
                leader, follower = "can0", "can1"
        elif not leader and not follower:
            raise TeleopError("至少为主夹爪或从夹爪填写 CAN 通道")
        if leader and follower and leader == follower:
            raise TeleopError("主从夹爪需要各用一条独立的 CAN 总线（通道不能相同）")
        return leader, follower

    # -- takeover (ownership handover without starting teleop) ---------------
    def takeover_arm(self, params: Dict[str, Any]) -> dict:
        with self._lock:
            if self._arms:
                raise TeleopError("机械臂遥操已经在运行，无需接管")
        leader_port, follower_port = self._arm_ports(params)
        devices = self._arm_devices(leader_port, follower_port)
        if (not self.fake and leader_port and follower_port
                and len(devices) < 2):
            raise TeleopError("主臂与从臂指向同一台设备（序列号相同）")
        self._takeover("arm", devices)
        return {"claimed": True}

    def takeover_gripper(self, params: Dict[str, Any]) -> dict:
        with self._lock:
            if self._grips:
                raise TeleopError("夹爪遥操已经在运行，无需接管")
        leader, follower = self._grip_channels(params)
        self._takeover("gripper", self._grip_devices(leader, follower))
        return {"claimed": True}

    def _takeover(self, kind: str, devices: List[ownership.Device]) -> None:
        label = "机械臂" if kind == "arm" else "夹爪"
        if not devices:
            raise TeleopError(f"没有可接管的{label}设备")
        self._release_stale_claim(kind, devices)
        self._refresh_owner_adapter()
        try:
            lease = self.registry.claim(
                ownership.TELEOP, ownership.EXCLUSIVE, devices, takeover=True)
        except OwnershipConflict:
            raise
        except Exception as exc:
            raise TeleopError(str(exc)) from exc
        with self._lock:
            if kind == "arm":
                self._arm_lease = lease
                self._arm_error = None
            else:
                self._grip_lease = lease
                self._grip_error = None
        self._obs("teleop.takeover", f"{label}设备已接管（未启动遥操）",
                  extra={"scope": kind})
        self._emit_log("session", "INFO", f"{label}设备已接管（未启动遥操）")
        self._mark_dirty()
        self._emit_state_now()

    def _release_stale_claim(self, kind: str, devices: List[ownership.Device]) -> None:
        """启动/接管前释放「已接管未启动」留下、但设备集合已经变了的旧租约。"""
        with self._lock:
            old = self._arm_lease if kind == "arm" else self._grip_lease
        if old is None or set(old.devices) == {dev.id for dev in devices}:
            return
        self.registry.release(old)
        with self._lock:
            if kind == "arm" and self._arm_lease is old:
                self._arm_lease = None
            elif kind == "gripper" and self._grip_lease is old:
                self._grip_lease = None

    # -- arm -----------------------------------------------------------------
    def start_arm(self, params: Dict[str, Any]) -> dict:
        if params.get("confirm") is not True:
            raise TeleopError("启动机械臂遥操前必须确认「机械臂周围无障碍、急停可及」")
        with self._lock:
            if self._arms:
                raise TeleopError("机械臂遥操已经在运行")
        leader_port, follower_port = self._arm_ports(params)
        want_master = bool(leader_port) or (self.fake and not follower_port)
        want_slave = bool(follower_port) or (self.fake and not leader_port)
        peer = str(params.get("peer") or "127.0.0.1").strip() or "127.0.0.1"
        arm_id = str(params.get("armId") or "armA").strip() or "armA"
        takeover = params.get("takeover") is True
        try:
            port = self._port(netports.ROLE_TELEOP_ARM)
        except (OSError, KeyError) as exc:
            raise TeleopError(f"遥操端口不可用: {exc}") from exc

        proxies: List[WorkerProcess] = []
        lease: Optional[ownership.Lease] = None
        try:
            with self._lock:
                if want_master:
                    self._arms[ROLE_MASTER] = WorkerProcess(
                        "master", "arm", leader_port or "fake", fake=self.fake,
                        on_state=self._on_worker_state,
                        on_log=self._on_worker_log, on_exit=self._on_worker_exit)
                if want_slave:
                    self._arms[ROLE_SLAVE] = WorkerProcess(
                        "slave", "arm", follower_port or "fake", fake=self.fake,
                        on_state=self._on_worker_state,
                        on_log=self._on_worker_log, on_exit=self._on_worker_exit)
                with self._lock:
                    proxies = list(self._arms.values())
                    grips = list(self._grips.values())
                self.registry.register_adapter(ownership.TeleopOwner(proxies, grips))
            devices = self._arm_devices(leader_port, follower_port)
            if (not self.fake and leader_port and follower_port
                    and len(devices) < 2):
                raise TeleopError("主臂与从臂指向同一台设备（序列号相同）")
            self._release_stale_claim("arm", devices)
            if devices:
                lease = self.registry.claim(
                    ownership.TELEOP, ownership.EXCLUSIVE, devices, takeover=takeover)
            with self._lock:
                self._arm_lease = lease
                self._arm_error = None
            for proxy in proxies:
                proxy.start()
            if want_master:
                self._wait_connected(self._arms[ROLE_MASTER])
            if want_slave:
                self._wait_connected(self._arms[ROLE_SLAVE])
            if want_master:
                self._arms[ROLE_MASTER].send(
                    "set_teleop", on=True,
                    params={"role": ROLE_MASTER, "arm_id": arm_id, "peer": peer,
                            "jport": port})
                self._wait_teleop_active(self._arms[ROLE_MASTER])
            if want_slave:
                self._arms[ROLE_SLAVE].send(
                    "set_teleop", on=True,
                    params={"role": ROLE_SLAVE, "arm_id": arm_id, "peer": peer,
                            "jport": port})
                self._wait_teleop_active(self._arms[ROLE_SLAVE])
            self._obs("teleop.started", "机械臂遥操已启动",
                      extra={"scope": "arm", "leader": leader_port,
                             "follower": follower_port, "arm_id": arm_id,
                             "port": port, "fake": self.fake})
            self._emit_log("session", "INFO",
                           f"机械臂遥操已启动（主臂={leader_port or '—'}，"
                           f"从臂={follower_port or '—'}，{arm_id}，端口 {port}）")
            self._mark_dirty()
            self._emit_state_now()
            return {"active": True, "port": port}
        except OwnershipConflict:
            self._cleanup_failed_start(proxies, lease, "arm")
            raise
        except Exception as exc:
            self._cleanup_failed_start(proxies, lease, "arm")
            self._obs("teleop.failed", f"机械臂遥操启动失败: {exc}",
                      level="ERROR", extra={"scope": "arm"})
            raise TeleopError(str(exc)) from exc

    def stop_arm(self) -> dict:
        with self._lock:
            proxies = list(self._arms.values())
            lease, self._arm_lease = self._arm_lease, None
        if not proxies:
            if lease is not None:
                self.registry.release(lease)
                with self._lock:
                    self._arm_error = None
                self._refresh_owner_adapter()
                self._emit_log("session", "INFO", "已取消机械臂接管（未启动遥操）")
                self._mark_dirty()
                self._emit_state_now()
            return {"active": False}
        self._stop_workers(proxies, lease, "arm")
        with self._lock:
            self._arms.clear()
            self._arm_error = None
        self._refresh_owner_adapter()
        self._obs("teleop.stopped", "机械臂遥操已停止并持位",
                  extra={"scope": "arm"})
        self._emit_log("session", "INFO", "机械臂遥操已停止（movej 持位，不失能）")
        self._mark_dirty()
        self._emit_state_now()
        return {"active": False}

    # -- gripper -------------------------------------------------------------
    def start_gripper(self, params: Dict[str, Any]) -> dict:
        with self._lock:
            if self._grips:
                raise TeleopError("夹爪遥操已经在运行")
        leader, follower = self._grip_channels(params)
        want_master = bool(leader)
        want_slave = bool(follower)
        peer = str(params.get("peer") or "127.0.0.1").strip() or "127.0.0.1"
        grip_id = str(params.get("gripId") or "gripA").strip() or "gripA"
        align = params.get("align", True) is not False
        torque_limit = float(params.get("torqueLimitNm") or 0.0)
        takeover = params.get("takeover") is True
        try:
            port = self._port(netports.ROLE_TELEOP_GRIPPER)
        except (OSError, KeyError) as exc:
            raise TeleopError(f"夹爪遥操端口不可用: {exc}") from exc

        proxies: List[WorkerProcess] = []
        lease: Optional[ownership.Lease] = None
        try:
            with self._lock:
                if want_master:
                    self._grips[ROLE_MASTER] = WorkerProcess(
                        "gripper-master", "gripper", leader, fake=self.fake,
                        on_state=self._on_worker_state,
                        on_log=self._on_worker_log, on_exit=self._on_worker_exit)
                if want_slave:
                    self._grips[ROLE_SLAVE] = WorkerProcess(
                        "gripper-slave", "gripper", follower, fake=self.fake,
                        on_state=self._on_worker_state,
                        on_log=self._on_worker_log, on_exit=self._on_worker_exit)
                with self._lock:
                    proxies = list(self._grips.values())
                    arms = list(self._arms.values())
                self.registry.register_adapter(ownership.TeleopOwner(arms, proxies))
            devices = self._grip_devices(leader, follower)
            self._release_stale_claim("gripper", devices)
            if devices:
                lease = self.registry.claim(
                    ownership.TELEOP, ownership.EXCLUSIVE, devices, takeover=takeover)
            with self._lock:
                self._grip_lease = lease
                self._grip_error = None
            for proxy in proxies:
                proxy.start()
            if want_master:
                self._wait_connected(self._grips[ROLE_MASTER])
            if want_slave:
                self._wait_connected(self._grips[ROLE_SLAVE])
            common = {"role": "", "grip_id": grip_id, "gpeer": peer, "gport": port,
                      "align": align, "torque_limit_nm": torque_limit}
            if want_master:
                self._grips[ROLE_MASTER].send(
                    "set_teleop", on=True, params={**common, "role": ROLE_MASTER})
                self._wait_teleop_active(self._grips[ROLE_MASTER])
            if want_slave:
                self._grips[ROLE_SLAVE].send(
                    "set_teleop", on=True, params={**common, "role": ROLE_SLAVE})
                self._wait_teleop_active(self._grips[ROLE_SLAVE])
            self._obs("teleop.started", "夹爪遥操已启动",
                      extra={"scope": "gripper", "leader": leader,
                             "follower": follower, "grip_id": grip_id,
                             "port": port, "fake": self.fake})
            self._emit_log("session", "INFO",
                           f"夹爪遥操已启动（主={leader or '—'}，从={follower or '—'}，"
                           f"{grip_id}，端口 {port}）")
            self._mark_dirty()
            self._emit_state_now()
            return {"active": True, "port": port}
        except OwnershipConflict:
            self._cleanup_failed_start(proxies, lease, "gripper")
            raise
        except Exception as exc:
            self._cleanup_failed_start(proxies, lease, "gripper")
            self._obs("teleop.failed", f"夹爪遥操启动失败: {exc}",
                      level="ERROR", extra={"scope": "gripper"})
            raise TeleopError(str(exc)) from exc

    def stop_gripper(self) -> dict:
        with self._lock:
            proxies = list(self._grips.values())
            lease, self._grip_lease = self._grip_lease, None
        if not proxies:
            if lease is not None:
                self.registry.release(lease)
                with self._lock:
                    self._grip_error = None
                self._refresh_owner_adapter()
                self._emit_log("session", "INFO", "已取消夹爪接管（未启动遥操）")
                self._mark_dirty()
                self._emit_state_now()
            return {"active": False}
        self._stop_workers(proxies, lease, "gripper")
        with self._lock:
            self._grips.clear()
            self._grip_error = None
        self._refresh_owner_adapter()
        self._obs("teleop.stopped", "夹爪遥操已停止",
                  extra={"scope": "gripper"})
        self._emit_log("session", "INFO", "夹爪遥操已停止（保持当前位置，不失能）")
        self._mark_dirty()
        self._emit_state_now()
        return {"active": False}

    def _stop_workers(self, proxies: List[WorkerProcess], lease: Optional[ownership.Lease],
                      kind: str) -> None:
        # Ordered release: stop teleop -> hold -> close link -> close device -> wait exit.
        for proxy in proxies:
            proxy.stop_teleop()
        if kind == "arm":
            for proxy in proxies:
                proxy.hold_position()
        for proxy in proxies:
            proxy.close_link()
        for proxy in proxies:
            proxy.mark_expected()
            proxy.close_serial()
        alive: List[str] = []
        for proxy in proxies:
            if not proxy.wait_exit(ownership.CLOSE_TIMEOUT_S):
                alive.append(proxy.name)
        if alive:
            for proxy in proxies:
                if proxy.name in alive:
                    proxy.terminate("stop-timeout")
            if lease is not None:
                self.registry.release(
                    lease, abnormal=("crash", f"遥操 worker 未退出: {', '.join(alive)}"))
                lease = None
        if lease is not None:
            self.registry.release(lease)

    # -- emergency stop ------------------------------------------------------
    def emergency_stop(self) -> dict:
        with self._lock:
            arms = list(self._arms.values())
            grips = list(self._grips.values())
        workers = [*arms, *grips]
        if not workers:
            return {"ok": False, "error": "同构遥操未启动"}
        errors: Dict[str, str] = {}

        def run(name: str, proxy: WorkerProcess) -> None:
            err = proxy.emergency_stop()
            if err:
                errors[name] = err

        threads: List[threading.Thread] = []
        for proxy in workers:
            t = threading.Thread(target=run, args=(proxy.name, proxy), daemon=True)
            t.start()
            threads.append(t)
        for t in threads:
            t.join(timeout=6.0)
        # 急停后一定要拆干净：worker 停掉、租约放掉，否则界面会卡在已连接/运行中。
        with self._lock:
            arm_lease, self._arm_lease = self._arm_lease, None
            grip_lease, self._grip_lease = self._grip_lease, None
        if arms:
            self._stop_workers(arms, arm_lease, "arm")
        if grips:
            self._stop_workers(grips, grip_lease, "gripper")
        with self._lock:
            self._arms.clear()
            self._grips.clear()
            self._arm_error = None
            self._grip_error = None
        self._refresh_owner_adapter()
        ok = not errors
        error_text = "; ".join(f"{name}: {err}"
                               for name, err in sorted(errors.items()))
        self._obs("teleop.estop",
                  "遥操急停已下发（全部停止）" if ok
                  else f"遥操急停失败: {error_text}",
                  level="INFO" if ok else "ERROR")
        self._emit_log("session", "INFO" if ok else "ERROR",
                       "急停已下发（全停并释放设备）" if ok
                       else f"急停失败: {error_text}")
        self._mark_dirty()
        self._emit_state_now()
        if not ok:
            return {"ok": False, "error": error_text, "errors": errors}
        return {"ok": True}

    def arm_action(self, action: str, side: str = "both") -> dict:
        with self._lock:
            arms = dict(self._arms)
        targets = [arms[r] for r in (ROLE_MASTER, ROLE_SLAVE)
                   if r in arms and (side == "both" or side == r)]
        if not targets:
            raise TeleopError("没有匹配的机械臂 worker")
        for proxy in targets:
            proxy.arm_action(action)
        return {"ok": True}

    def set_payload(self, mass: float, com: List[float], side: str = "master") -> dict:
        with self._lock:
            proxy = self._arms.get(side)
        if proxy is None:
            raise TeleopError(f"{side} 机械臂 worker 未运行")
        proxy.send("set_payload", mass=float(mass), com=[float(v) for v in com])
        return {"ok": True}

    # -- shutdown ------------------------------------------------------------
    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.stop_arm()
        except Exception:  # noqa: BLE001
            log.warning("停止遥操臂 worker 失败", exc_info=True)
        try:
            self.stop_gripper()
        except Exception:  # noqa: BLE001
            log.warning("停止遥操夹爪 worker 失败", exc_info=True)
        with self._lock:
            extras = [*self._arms.values(), *self._grips.values()]
        for proxy in extras:
            proxy.terminate("close")
        self._state_stop.set()
        self._state_thread.join(timeout=1.0)
