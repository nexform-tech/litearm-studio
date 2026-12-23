"""Headless teleop worker child process — one process per arm or gripper.

The parent daemon spawns this module with ``--teleop-worker`` followed by the device
arguments. It instantiates the vendored reference ``ArmWorker`` / ``GripWorker``, keeps
the device open, and exchanges newline-delimited JSON over stdin/stdout:

* parent → child: ``{"id": 1, "cmd": "...", ...}``
* child → parent: ``{"type": "ready"|"state"|"log"|"reply", ...}``

Because the child has its own interpreter, the vendored SDK copies under ``ref/_vendor``
and ``litegrip`` never touch the daemon's own SDK copies (issue #294).
"""
from __future__ import annotations

import argparse
import dataclasses
import json
import logging
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Dict, Optional

_HERE = Path(__file__).resolve().parent
_REF_DIR = _HERE / "ref"
_VENDOR_DIR = _REF_DIR / "_vendor"

_write_lock = threading.Lock()


def _emit(payload: Dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    with _write_lock:
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except (BrokenPipeError, ValueError):
            pass


def _log(level: str, text: str) -> None:
    _emit({"type": "log", "level": level, "text": str(text),
           "ts": round(time.time(), 3)})


def _to_dict(obj: Any) -> Dict[str, Any]:
    if dataclasses.is_dataclass(obj):
        return dataclasses.asdict(obj)
    return dict(vars(obj))


# ───────────────────────────── fake devices (--fake) ─────────────────────────────


class _FakeArmFactory:
    """Patch ``litearm.Arm`` so the reference worker talks to the vendored fake transport."""

    def install(self) -> None:
        from .ref.arm_sdk import import_arm_sdk
        import_arm_sdk()
        import litearm as pa
        from litearm.testing import FakeTransport
        real = pa.Arm
        parent = self

        class FakeArm(real):  # type: ignore[misc, valid-type]
            def __init__(self, port: Optional[str] = None, **kwargs: Any):
                def transport(_port: str):
                    tr = FakeTransport(port=_port, timeout=0.2,
                                       fw="Litearm1.8.0-7J", n=7)
                    parent.transports.append(tr)
                    return tr
                super().__init__(port="fake", transport_factory=transport, **kwargs)

        pa.Arm = FakeArm

    def __init__(self) -> None:
        self.transports: list = []


class _FakeCfg:
    def __init__(self, channel: str):
        self.channel = channel
        self.pos_closed_rad = 0.114
        self.pos_open_rad = -1.491
        self.rad_to_mm = 74.8
        self.calibrated = True
        self.kp = 100.0
        self.kd = 2.0

    @property
    def close_sign(self) -> float:
        return 1.0 if self.pos_closed_rad >= self.pos_open_rad else -1.0


class _FakeGrip:
    """Duck-typed ``litegrip.LiteGrip`` for offline gripper teleop."""

    def __init__(self, channel: str, disable_on_disconnect: bool = False):
        self.channel = channel
        self.disable_on_disconnect = disable_on_disconnect
        self.config = _FakeCfg(channel)
        self.connected = False
        self.enabled = False
        self._running = False
        self._mode: Optional[str] = None
        self._grip_id = "gripA"
        self._started = 0.0
        self._frames = 0

    def connect(self):
        self.connected = True
        return True

    def load_calibration(self, path=None, *a, **k):
        return True

    def enable(self, *a, **k):
        self.enabled = True
        return True

    def disconnect(self):
        self.connected = False

    def teleop_start(self, mode, **kw):
        self._running = True
        self._mode = mode
        self._started = time.monotonic()
        self._grip_id = kw.get("grip_id", self._grip_id)
        return self.teleop_status()

    def teleop_stop(self, timeout: float = 2.0):
        self._running = False
        self._mode = None
        return {"active": False, "mode": None}

    def teleop_status(self):
        if not self._running:
            return {"active": False, "mode": None}
        self._frames += 1
        age = max(0.0, time.monotonic() - self._started)
        return {
            "active": True,
            "mode": self._mode,
            "topic": f"litearm/v4/{self._grip_id}/gripper_teleop",
            "frames": self._frames,
            "last_frame_age_ms": 12.5,
            "stale": False,
            "openness": 0.0,
            "position_mm": 0.0,
            "force_n": 0.0,
            "loop_hz": 50.0,
            "rejected": 0,
            "send_failed": 0,
            "fault": "",
            "matching": True,
            "torque_nm": 0.0,
            "over_torque": False,
            "torque_trips": 0,
            "uptime_s": round(age, 3),
        }


# ───────────────────────────── worker process ─────────────────────────────


class _WorkerProcess:
    def __init__(self, kind: str, device: str, fake: bool) -> None:
        self.kind = kind
        self.device = device
        self.fake = bool(fake)
        self._worker: Any = None
        self._teleop_running = threading.Event()
        self._done = threading.Event()
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="teleop-cmd")
        self._closing = False

    # -- worker construction -------------------------------------------------
    def _build_arm(self):
        from .ref.arm_worker import ArmWorker

        outer = self

        class StudioArmWorker(ArmWorker):
            def _run_teleop(self) -> None:  # type: ignore[override]
                outer._teleop_running.set()
                try:
                    super()._run_teleop()
                finally:
                    outer._teleop_running.clear()

        if self.fake:
            _FakeArmFactory().install()
            port = self.device or "fake"
        else:
            port = None if self.device in ("", "fake") else self.device
        return StudioArmWorker(
            port=port,
            on_log=lambda text: _log("INFO", text),
        )

    def _build_gripper(self):
        from .ref.grip_worker import GripWorker

        if self.fake:
            return GripWorker(
                gcan=self.device,
                on_log=lambda text: _log("INFO", text),
                gripper_factory=lambda channel: _FakeGrip(channel),
            )
        # Production: the vendored litegrip lives next to ref/, i.e. this package dir.
        package_dir = str(_HERE)
        if package_dir not in sys.path:
            sys.path.insert(0, package_dir)
        return GripWorker(gcan=self.device,
                          on_log=lambda text: _log("INFO", text))

    def start(self) -> None:
        if self.kind == "arm":
            self._worker = self._build_arm()
        else:
            self._worker = self._build_gripper()
        self._worker.start()
        threading.Thread(target=self._publish_loop, name="teleop-publish",
                         daemon=True).start()

    def _publish_loop(self) -> None:
        while not self._done.is_set():
            if self._worker is not None:
                try:
                    snap = _to_dict(self._worker.snapshot())
                    if (self.fake and self.kind == "arm" and snap.get("enabled")
                            and isinstance(snap.get("err"), list)):
                        # 桩固件的 err 恒为 0；真机使能后每轴 err 是 1。模拟模式下按
                        # 真机口径归一化，免得界面把健康的模拟臂全标成故障红。
                        snap["err"] = [1 if e == 0 else e for e in snap["err"]]
                    _emit({"type": "state", "kind": self.kind, "state": snap})
                except Exception:  # noqa: BLE001 - a snapshot failure must not kill the loop
                    logging.getLogger(__name__).exception("snapshot failed")
            self._done.wait(0.1)

    # -- commands ------------------------------------------------------------
    def handle(self, msg: Dict[str, Any]) -> None:
        mid = msg.get("id")
        cmd = msg.get("cmd")
        try:
            if cmd == "emergency_stop":
                ok, err = self._emergency_stop()
                self._reply(mid, ok, error=err)
            elif cmd == "shutdown" or cmd == "close_serial":
                self.shutdown()
                self._reply(mid, True)
                self._done.set()
            else:
                self._executor.submit(self._handle_serial, mid, msg)
        except Exception as exc:  # noqa: BLE001
            self._reply(mid, False, error=f"{type(exc).__name__}: {exc}")

    def _reply(self, mid: Any, ok: bool, *, error: str = "",
               value: Any = None) -> None:
        payload: Dict[str, Any] = {"type": "reply", "id": mid, "ok": bool(ok)}
        if error:
            payload["error"] = error
        if value is not None:
            payload["value"] = value
        _emit(payload)

    def _handle_serial(self, mid: Any, msg: Dict[str, Any]) -> None:
        cmd = msg.get("cmd")
        try:
            if cmd == "set_teleop":
                self._set_teleop(bool(msg.get("on")), msg.get("params") or {})
                self._reply(mid, True)
            elif cmd == "stop_teleop":
                self._stop_teleop()
                self._reply(mid, True)
            elif cmd == "hold_position":
                self._wait_hold()
                self._reply(mid, True)
            elif cmd == "close_link":
                self._close_link()
                self._reply(mid, True)
            elif cmd == "enable":
                self._arm_call("enable_arm")
                self._reply(mid, True)
            elif cmd == "clear_faults":
                self._arm_call("clear_faults")
                self._reply(mid, True)
            elif cmd == "reset_arm":
                self._arm_call("reset_arm")
                self._reply(mid, True)
            elif cmd == "go_home":
                self._arm_call("go_home")
                self._reply(mid, True)
            elif cmd == "set_payload":
                if self.kind != "arm":
                    raise ValueError("set_payload needs an arm worker")
                self._worker.set_payload(float(msg.get("mass", 0.0)),
                                         list(msg.get("com", [0.0, 0.0, 0.0])))
                self._reply(mid, True)
            else:
                self._reply(mid, False, error=f"未知命令 {cmd!r}")
        except Exception as exc:  # noqa: BLE001
            self._reply(mid, False, error=f"{type(exc).__name__}: {exc}")

    def _arm_call(self, name: str) -> None:
        if self.kind != "arm":
            raise ValueError(f"{name} needs an arm worker")
        getattr(self._worker, name)()

    def _set_teleop(self, on: bool, params: Dict[str, Any]) -> None:
        if self.kind == "arm":
            from .ref.arm_worker import TeleopParams
            p = TeleopParams(
                role=str(params["role"]),
                arm_id=str(params.get("arm_id") or "armA"),
                peer=str(params.get("peer") or ""),
                jport=int(params["jport"]),
            )
            self._worker.set_teleop(on, p if on else None)
        else:
            from .ref.grip_worker import GripTeleopParams
            p = GripTeleopParams(
                role=str(params["role"]),
                grip_id=str(params.get("grip_id") or "gripA"),
                gpeer=str(params.get("gpeer") or ""),
                gport=int(params["gport"]),
                align=bool(params.get("align", True)),
                torque_limit_nm=float(params.get("torque_limit_nm", 0.0)),
            )
            self._worker.set_teleop(on, p if on else None)

    def _stop_teleop(self) -> None:
        if self.kind == "arm":
            self._worker.set_teleop(False)
            self._wait_hold()
        else:
            self._worker.set_teleop(False)
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                snap = self._worker.snapshot()
                if not snap.teleop_active:
                    return
                time.sleep(0.05)

    def _wait_hold(self) -> None:
        if self.kind != "arm":
            return
        deadline = time.monotonic() + 35.0
        while time.monotonic() < deadline:
            if not self._teleop_running.is_set():
                return
            time.sleep(0.05)

    def _close_link(self) -> None:
        if self.kind != "arm":
            return
        for name in ("_close_sub", "_close_pub"):
            fn = getattr(self._worker, name, None)
            if callable(fn):
                try:
                    fn()
                except Exception:  # noqa: BLE001
                    logging.getLogger(__name__).exception("%s failed", name)

    def _emergency_stop(self) -> tuple[bool, str]:
        if self.kind != "arm":
            try:
                self._worker.set_teleop(False)
            except Exception as exc:  # noqa: BLE001
                return False, str(exc)
            return True, ""
        self._worker.emergency_stop()
        deadline = time.monotonic() + 2.5
        while time.monotonic() < deadline:
            out = self._worker.emergency_outcome()
            if out is not None:
                ok, err = out
                return bool(ok), str(err or "")
            time.sleep(0.05)
        return False, "急停没有在 2.5s 内拿到结果（最坏等 1.2s 应答超时）"

    def shutdown(self) -> None:
        if self._closing:
            return
        self._closing = True
        w = self._worker
        if w is not None:
            try:
                if self.kind == "arm":
                    w.shutdown(timeout=8.0)
                else:
                    w.stop(timeout=5.0)
            except Exception:  # noqa: BLE001
                logging.getLogger(__name__).exception("worker shutdown failed")


def main(argv: Optional[list] = None) -> int:
    parser = argparse.ArgumentParser(prog="litearm-studio-daemon --teleop-worker")
    parser.add_argument("--kind", choices=("arm", "gripper"), required=True)
    parser.add_argument("--device", default="")
    parser.add_argument("--fake", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.WARNING, stream=sys.stderr,
                        format="%(levelname)s %(name)s: %(message)s")
    try:
        sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001
        pass

    proc = _WorkerProcess(args.kind, args.device, args.fake)
    proc.start()
    _emit({"type": "ready", "kind": args.kind, "pid": os.getpid()})

    def _reader() -> None:
        for line in sys.stdin:
            if proc._done.is_set():
                break
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                _log("WARN", f"无法解析父进程命令: {line[:120]}")
                continue
            if isinstance(msg, dict):
                proc.handle(msg)
        # 父进程退出 (或 daemon 崩溃) 时 stdin 会 EOF: 必须自己收尾 (持位 + 关 zenoh +
        # 关设备), 不能把串口/CAN 留在孤儿进程里。
        if not proc._done.is_set():
            proc.shutdown()
            proc._done.set()

    threading.Thread(target=_reader, name="teleop-stdin", daemon=True).start()
    proc._done.wait()
    proc._executor.shutdown(wait=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
