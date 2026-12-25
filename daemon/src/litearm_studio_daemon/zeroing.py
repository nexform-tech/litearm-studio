"""Joint zero-calibration job controller (issued by issue #273).

The calibration algorithms live in the ``litearm_auto_zero`` library (submodule
``sdk/litearm-auto-zero``).  This module is only the daemon-side adapter:

* runs :class:`~litearm_auto_zero.ZeroingSession` on a dedicated thread so the
  single-threaded command executor and the 50 Hz state poll stay responsive;
* turns its structured events into ``zero_state`` broadcast frames;
* accepts manual jog/write/cancel commands and keeps the arm held after a
  successful write or auto-zero until the host disables it (``zero_stop``);
* releases the session and restores RAM soft limits on stop, failure, link loss
  and disconnect.

The manual prompt-driven helper in the library is intentionally not used here:
the daemon drives ``manual_begin/set_jog/tick/write/cancel`` directly so the UI
can stay synchronous with the browser (see README of litearm-auto-zero).
"""

from __future__ import annotations

import copy
import logging
import math
import threading
import time
from typing import Any, Callable, Dict, List, Optional

from litearm_auto_zero import (
    ArmEnabledError,
    FirmwareTooOldError,
    PreflightError,
    ZeroingCancelled,
    ZeroingError as LibraryZeroingError,
    ZeroingEvent,
    ZeroingOptions,
    ZeroingSession,
    parse_axes,
)
from litearm_auto_zero.constants import DEFAULT_AXES

from .errors import ZeroingError

log = logging.getLogger("litearm_studio_daemon.zeroing")

#: The library requires 0x0C motor zero and 0x23 RAM limits.
FW_MIN_VERSION = (1, 14, 2)

#: 自动标零推进/回零速度范围（rad/s），与 litearm-auto-zero 的 --v-seek 一致。
AUTO_SPEED_MIN = 0.02
AUTO_SPEED_MAX = 3.0
FW_MIN_TEXT = "1.14.2"


def _initial_state() -> Dict[str, Any]:
    return {
        "rev": 0,
        "active": False,
        "phase": "idle",
        "mode": None,
        "axis": None,
        "side": None,
        "index": None,
        "total": None,
        "axes": None,
        "q": None,
        "manualAxis": None,
        "holding": False,
        "results": [],
        "ok": None,
        "cancelled": False,
        "error": None,
    }


_PRECHECK_TEXT = {
    "not_connected": ("机械臂未连接", "The arm is not connected."),
    "sim": ("仿真模式下不能标零，请连接实机。",
            "Zeroing is not available in simulation. Connect to the real arm."),
    "arm_busy": ("机械臂正在执行其他运动或任务，请先等待结束。",
                 "The arm is busy with another motion or job."),
    "zero_gravity": ("请先退出零重力再标零。",
                     "Leave zero gravity before zeroing."),
    "unsupported_arm": ("标零仅支持 7 轴机械臂。",
                        "Zeroing supports 7-joint arms only."),
}


def _status_from_code(code: Optional[str]) -> str:
    if code == "ok":
        return "written"
    if code == "seek_only":
        return "seek_only"
    if code == "verify_failed":
        return "verify_failed"
    return "failed"


def _event_result(event: ZeroingEvent) -> Dict[str, Any]:
    return {
        "axis": event.axis,
        "status": _status_from_code(event.code),
        "code": event.code,
        "detail": event.detail or "",
        "qAfter": event.q,
    }


def _axis_result(result: Any) -> Dict[str, Any]:
    return {
        "axis": int(getattr(result, "axis", 0) or 0),
        "status": str(getattr(result, "status", "failed")),
        "code": getattr(result, "code", None),
        "detail": str(getattr(result, "detail", "") or ""),
        "qAfter": getattr(result, "q_after", None),
    }


def _merge_result(results: List[Dict[str, Any]],
                  item: Dict[str, Any]) -> List[Dict[str, Any]]:
    axis = item.get("axis")
    out = [r for r in results if r.get("axis") != axis]
    out.append(item)
    out.sort(key=lambda r: int(r.get("axis") or 0))
    return out


def _error_dict(err: ZeroingError) -> Dict[str, Any]:
    return {
        "reason": err.reason,
        "message": str(err),
        "messageEn": err.message_en,
        "detail": dict(err.detail),
    }


def _to_daemon_error(exc: BaseException, *, axis: Optional[int] = None) -> ZeroingError:
    """Translate a library/SDK exception into the wire-facing reason table."""
    if isinstance(exc, FirmwareTooOldError):
        current = getattr(exc, "current", "") or "unknown"
        return ZeroingError(
            "firmware_too_old",
            f"固件版本过低：当前 {current}，需要 {FW_MIN_TEXT} 或更高。",
            message_en=(f"Firmware too old: current {current}, "
                        f"requires {FW_MIN_TEXT} or later."),
            detail={"current": current, "required": FW_MIN_TEXT},
            axis=axis,
        )
    if isinstance(exc, ArmEnabledError):
        axes = list(getattr(exc, "axes", []) or [])
        return ZeroingError(
            "arm_enabled",
            "机械臂处于使能状态，需先失能后才能标零。",
            message_en="The arm is enabled; disable it before zeroing.",
            detail={"axes": axes},
            axis=axis,
        )
    if isinstance(exc, PreflightError):
        problems = []
        for item in getattr(exc, "problems", []) or []:
            if isinstance(item, tuple) and len(item) == 2:
                problems.append({"axis": item[0], "reason": str(item[1])})
            else:
                problems.append({"reason": str(item)})
        return ZeroingError(
            "preflight_failed",
            "前置检查未通过，未做任何运动。",
            message_en="Preflight checks failed; no motion was performed.",
            detail={"problems": problems},
            axis=axis,
        )
    code = getattr(exc, "code", None)
    detail = getattr(exc, "detail", None) or str(exc)
    reason = code if isinstance(code, str) and code else "failed"
    if reason == "feedback_missing":
        message = "读不到全部关节的反馈，请检查电源、急停与接线。"
        message_en = ("Feedback missing for at least one joint; check power, "
                      "E-stop and wiring.")
    elif reason == "enable_failed":
        message = "整臂使能失败，无法开始标零。"
        message_en = "The arm could not be enabled for zeroing."
    elif reason == "not_enabled":
        message = "整臂需全部使能保持才能继续。"
        message_en = "All joints must be enabled and holding to continue."
    elif reason == "write_unconfirmed":
        message = "写入零点后 8 秒内没有应答。"
        message_en = "No reply within 8 s after writing the zero."
    elif reason == "reenable_failed":
        message = "写入零点后重新使能失败。"
        message_en = "Could not re-enable the joint after writing the zero."
    elif reason == "disable_failed":
        message = "失能整臂失败，无法开始标零。"
        message_en = "Could not disable the arm before zeroing."
    else:
        message = str(detail) or f"{type(exc).__name__}: {exc}"
        message_en = message
    return ZeroingError(
        reason, message, message_en=message_en,
        detail={"detail": str(detail)}, axis=axis,
    )


class ZeroingManager:
    """Owns one zeroing job at a time for a :class:`Session`."""

    def __init__(self, session: Any, *,
                 session_factory: Callable[..., Any] = ZeroingSession,
                 stop_wait_s: float = 12.0,
                 write_timeout_s: float = 20.0,
                 manual_hz: float = 50.0,
                 log_fn: Optional[Callable[[str, str], None]] = None):
        self._session = session
        self._session_factory = session_factory
        self._stop_wait_s = float(stop_wait_s)
        self._write_timeout_s = float(write_timeout_s)
        self._manual_hz = float(manual_hz)
        self._log_fn = log_fn
        self._lock = threading.RLock()
        self._state = _initial_state()
        self._thread: Optional[threading.Thread] = None
        self._live: Any = None
        self._stop_req = threading.Event()
        self._pending_write: Optional[Dict[str, Any]] = None

    # ── 对外状态 ──
    def status(self) -> Dict[str, Any]:
        with self._lock:
            return copy.deepcopy(self._state)

    def busy(self) -> bool:
        with self._lock:
            thread = self._thread
            return bool(self._state.get("active")) or (
                thread is not None and thread.is_alive())

    # ── 状态广播 ──
    def _publish(self, snapshot: Optional[Dict[str, Any]] = None) -> None:
        if snapshot is None:
            with self._lock:
                snapshot = copy.deepcopy(self._state)
        try:
            self._session._broadcast({"t": "zero_state", **snapshot})
        except Exception:  # noqa: BLE001 - 广播失败不能拖垮标零线程
            log.debug("zero_state 广播失败", exc_info=True)

    def _update(self, **changes: Any) -> Dict[str, Any]:
        with self._lock:
            self._state.update(changes)
            self._state["rev"] = int(self._state.get("rev", 0)) + 1
            snapshot = copy.deepcopy(self._state)
        self._publish(snapshot)
        return snapshot

    def _log(self, text: str, level: str = "INFO") -> None:
        if self._log_fn is not None:
            self._log_fn(text, level)
            return
        fn = {
            "ERROR": log.error,
            "WARN": log.warning,
            "OK": log.info,
        }.get(str(level).upper(), log.info)
        fn("zeroing: %s", text)

    def _on_event(self, event: ZeroingEvent) -> None:
        try:
            grace_write = False
            with self._lock:
                st = self._state
                changed = True
                if event.kind == "axis_start":
                    st["axis"] = event.axis
                    st["index"] = event.index
                    st["total"] = event.total
                    st["side"] = None
                elif event.kind == "phase":
                    phase = event.phase
                    mapped = {
                        "seek": "seeking",
                        "return": "returning",
                        "write": "writing",
                        "verify": "verifying",
                    }.get(phase or "")
                    if mapped:
                        st["phase"] = mapped
                        if event.axis is not None:
                            st["axis"] = event.axis
                        if event.side is not None:
                            st["side"] = event.side
                        if mapped == "writing":
                            grace_write = True
                    elif phase == "cancelled":
                        st["cancelled"] = True
                    else:
                        changed = False
                elif event.kind in ("stop_found", "q_zero"):
                    if event.axis is not None:
                        st["axis"] = event.axis
                    if event.side is not None:
                        st["side"] = event.side
                    if event.q is not None:
                        st["q"] = event.q
                elif event.kind == "axis_done":
                    st["results"] = _merge_result(st["results"], _event_result(event))
                    if event.axis is not None:
                        st["axis"] = event.axis
                elif event.kind == "manual_released":
                    st["phase"] = "manual"
                    st["axis"] = event.axis
                    st["manualAxis"] = event.axis
                elif event.kind == "manual_written":
                    st["results"] = [_event_result(event)]
                    st["ok"] = event.code == "ok"
                    st["q"] = event.q
                elif event.kind == "manual_cancelled":
                    st["manualAxis"] = None
                else:
                    changed = False
                if not changed:
                    return
                st["rev"] = int(st.get("rev", 0)) + 1
                snapshot = copy.deepcopy(st)
            if grace_write:
                grace = getattr(self._session, "note_zeroing_write", None)
                if callable(grace):
                    grace()
            self._publish(snapshot)
        except Exception:  # noqa: BLE001 - 回调异常不能中断标定流程
            log.warning("zeroing 事件处理失败", exc_info=True)

    # ── 起始条件 ──
    def _precheck_error(self) -> Optional[ZeroingError]:
        precheck = getattr(self._session, "zeroing_precheck", None)
        if not callable(precheck):
            return None
        problem = precheck()
        if not problem:
            return None
        reason, detail = problem
        zh, en = _PRECHECK_TEXT.get(
            reason, (str(detail or reason), str(detail or reason)))
        return ZeroingError(reason, zh, message_en=en,
                            detail={"detail": str(detail or "")})

    def _make_state_locked(self, *, mode: str, axes: Optional[List[int]],
                           axis: Optional[int]) -> Dict[str, Any]:
        """Reset the job snapshot; the caller holds ``self._lock``."""
        self._stop_req = threading.Event()
        if mode == "auto":
            total = len(axes or [])
            self._state.update({
                "active": True, "phase": "starting", "mode": "auto",
                "axis": None, "side": None, "index": None,
                "total": total, "axes": list(axes or []), "q": None,
                "manualAxis": None, "holding": False, "results": [],
                "ok": None, "cancelled": False, "error": None,
            })
        else:
            self._state.update({
                "active": True, "phase": "starting", "mode": "manual",
                "axis": axis, "side": None, "index": 1, "total": 1,
                "axes": [axis] if axis else [], "q": None,
                "manualAxis": None, "holding": False, "results": [],
                "ok": None, "cancelled": False, "error": None,
            })
        self._state["rev"] = int(self._state.get("rev", 0)) + 1
        return copy.deepcopy(self._state)

    # ── 开始自动标零 ──
    def start_auto(self, axes: Optional[Any] = None,
                   v_seek: Optional[Any] = None) -> Dict[str, Any]:
        if axes is None or axes == "":
            axes_list = list(DEFAULT_AXES)
        else:
            try:
                axes_list = parse_axes(axes=axes)
            except ValueError as exc:
                raise ZeroingError("invalid_axes", str(exc),
                                   message_en=str(exc)) from None
        options = ZeroingOptions()
        if v_seek is not None and v_seek != "":
            try:
                speed = float(v_seek)
            except (TypeError, ValueError):
                speed = float("nan")
            if not math.isfinite(speed) or not (
                AUTO_SPEED_MIN <= speed <= AUTO_SPEED_MAX
            ):
                raise ZeroingError(
                    "invalid_speed",
                    f"标零速度需在 {AUTO_SPEED_MIN:g}–{AUTO_SPEED_MAX:g} rad/s 之间。",
                    message_en=(
                        f"Zeroing speed must be between {AUTO_SPEED_MIN:g} "
                        f"and {AUTO_SPEED_MAX:g} rad/s."
                    ),
                )
            options = ZeroingOptions(v_seek=speed)
        err = self._precheck_error()
        if err is not None:
            raise err
        arm = self._session.zeroing_arm()
        if arm is None:
            raise ZeroingError("not_connected", "机械臂未连接。",
                               message_en="The arm is not connected.")
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                raise ZeroingError("busy", "标零作业正在进行中。",
                                   message_en="A zeroing job is already running.")
            snapshot = self._make_state_locked(
                mode="auto", axes=axes_list, axis=None)
            stop_req = self._stop_req
            ready = threading.Event()
            box: Dict[str, Any] = {}
            thread = threading.Thread(
                target=self._auto_main,
                args=(arm, axes_list, options, stop_req, ready, box),
                name="litearm-zero-auto", daemon=True)
            self._thread = thread
            thread.start()
        self._publish(snapshot)
        return self._await_ready(ready, box, stop_req)

    def _await_ready(self, ready: threading.Event, box: Dict[str, Any],
                     stop_req: threading.Event) -> Dict[str, Any]:
        if not ready.wait(timeout=25.0):
            stop_req.set()
            raise ZeroingError(
                "start_timeout", "标零启动超时（25 秒）。",
                message_en="Zeroing did not start within 25 s.")
        error = box.get("error")
        if error is not None:
            raise error
        return self.status()

    def _auto_main(self, arm: Any, axes: List[int], options: ZeroingOptions,
                   stop_req: threading.Event, ready: threading.Event,
                   box: Dict[str, Any]) -> None:
        session = None
        try:
            session = self._session_factory(
                arm, options=options, stop_event=stop_req,
                on_event=self._on_event, log=self._log)
            with self._lock:
                self._live = session
            session.open(disable_if_enabled=True)
            ready.set()
            results = session.auto_zero(axes)
            snap = _safe_snapshot(session)
            holding = bool(snap.get("controlling"))
            ok = (len(results) == len(axes)
                  and all(getattr(r, "status", "") == "written" for r in results))
            self._update(
                results=[_axis_result(r) for r in results],
                ok=ok, holding=holding, cancelled=False, error=None,
                manualAxis=None,
                phase="holding" if holding else ("done" if ok else "failed"),
            )
            if holding:
                while not stop_req.wait(0.05):
                    if not getattr(self._session, "connected", True):
                        break
        except ZeroingCancelled:
            with self._lock:
                partial = list(getattr(session, "results", []) or [])
            changes: Dict[str, Any] = {"cancelled": True, "phase": "idle"}
            if partial:
                changes["results"] = [_axis_result(r) for r in partial]
            self._update(**changes)
        except Exception as exc:  # noqa: BLE001
            err = _to_daemon_error(exc)
            if not ready.is_set():
                box["error"] = err
                ready.set()
            with self._lock:
                partial = list(getattr(session, "results", []) or [])
            changes = {"ok": False, "error": _error_dict(err),
                       "cancelled": False, "phase": "failed"}
            if partial:
                changes["results"] = [_axis_result(r) for r in partial]
            self._update(**changes)
        finally:
            if session is not None:
                try:
                    session.close()
                except Exception:  # noqa: BLE001
                    log.warning("关闭标零会话失败", exc_info=True)
            with self._lock:
                self._state.update({
                    "active": False, "holding": False, "manualAxis": None})
                if self._state.get("ok") is None and self._state.get("error") is None:
                    if self._state.get("cancelled"):
                        self._state["phase"] = "idle"
                    elif not self._state.get("active"):
                        self._state["phase"] = "idle"
                elif self._state.get("ok") is not None:
                    self._state["phase"] = ("done" if self._state["ok"] else "failed")
                elif self._state.get("error") is not None:
                    self._state["phase"] = "failed"
                self._state["rev"] = int(self._state.get("rev", 0)) + 1
                snapshot = copy.deepcopy(self._state)
                self._live = None
                if self._thread is threading.current_thread():
                    self._thread = None
            ready.set()
            self._publish(snapshot)

    # ── 手动标零 ──
    def start_manual(self, axis: Any) -> Dict[str, Any]:
        try:
            axis_i = int(axis)
        except (TypeError, ValueError):
            raise ZeroingError("invalid_axis", "关节号需为 1..7。",
                               message_en="Joint must be 1..7.") from None
        if axis_i not in range(1, 8):
            raise ZeroingError("invalid_axis", "关节号需为 1..7。",
                               message_en="Joint must be 1..7.")
        err = self._precheck_error()
        if err is not None:
            raise err
        arm = self._session.zeroing_arm()
        if arm is None:
            raise ZeroingError("not_connected", "机械臂未连接。",
                               message_en="The arm is not connected.")
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                raise ZeroingError("busy", "标零作业正在进行中。",
                                   message_en="A zeroing job is already running.")
            snapshot = self._make_state_locked(
                mode="manual", axes=None, axis=axis_i)
            stop_req = self._stop_req
            ready = threading.Event()
            box: Dict[str, Any] = {}
            thread = threading.Thread(
                target=self._manual_main,
                args=(arm, axis_i, stop_req, ready, box),
                name="litearm-zero-manual", daemon=True)
            self._thread = thread
            thread.start()
        self._publish(snapshot)
        return self._await_ready(ready, box, stop_req)

    def _manual_main(self, arm: Any, axis: int, stop_req: threading.Event,
                     ready: threading.Event, box: Dict[str, Any]) -> None:
        session = None
        try:
            session = self._session_factory(
                arm, options=ZeroingOptions(), stop_event=stop_req,
                on_event=self._on_event, log=self._log)
            with self._lock:
                self._live = session
            session.open(disable_if_enabled=True)
            session.manual_begin(axis)
            self._update(phase="manual", manualAxis=axis, axis=axis,
                         holding=True)
            ready.set()
            while not stop_req.is_set():
                with self._lock:
                    req = self._pending_write
                    if req is not None:
                        self._pending_write = None
                if req is not None:
                    grace = getattr(self._session, "note_zeroing_write", None)
                    if callable(grace):
                        grace()
                    self._update(phase="writing")
                    try:
                        res = session.manual_write()
                        snap = _safe_snapshot(session)
                        holding = bool(snap.get("controlling"))
                        ok = getattr(res, "status", "") == "written"
                        result = _axis_result(res)
                        self._update(
                            results=[result], ok=ok, holding=holding,
                            error=None, manualAxis=None,
                            q=getattr(res, "q_after", None),
                            phase="holding" if holding else (
                                "done" if ok else "failed"))
                        req["result"] = result
                    except ZeroingCancelled:
                        req["error"] = ZeroingError(
                            "cancelled", "手动标零已取消。",
                            message_en="Manual zeroing was cancelled.")
                        self._update(cancelled=True, manualAxis=None,
                                     holding=bool(
                                         _safe_snapshot(session).get(
                                             "controlling")))
                    except Exception as exc:  # noqa: BLE001
                        err = _to_daemon_error(exc, axis=axis)
                        req["error"] = err
                        holding = bool(
                            _safe_snapshot(session).get("controlling"))
                        self._update(ok=False, error=_error_dict(err),
                                     manualAxis=None, holding=holding,
                                     phase="failed")
                    finally:
                        req["event"].set()
                    if stop_req.is_set():
                        break
                    if bool(_safe_snapshot(session).get("controlling")):
                        while not stop_req.wait(0.05):
                            if not getattr(self._session, "connected", True):
                                break
                    break
                try:
                    session.manual_tick()
                except ZeroingCancelled:
                    break
                except Exception as exc:  # noqa: BLE001
                    err = _to_daemon_error(exc, axis=axis)
                    self._update(ok=False, error=_error_dict(err),
                                 phase="failed")
                    break
                time.sleep(1.0 / self._manual_hz)
        except ZeroingCancelled:
            self._update(cancelled=True, phase="idle")
        except Exception as exc:  # noqa: BLE001
            err = _to_daemon_error(exc, axis=axis)
            if not ready.is_set():
                box["error"] = err
                ready.set()
            self._update(ok=False, error=_error_dict(err),
                         cancelled=False, phase="failed")
        finally:
            with self._lock:
                req, self._pending_write = self._pending_write, None
                if req is not None and not req["event"].is_set():
                    err = ZeroingError(
                        "failed", "手动标零已结束。",
                        message_en="Manual zeroing has ended.")
                    req["error"] = req.get("error") or err
                    req["event"].set()
            if session is not None:
                try:
                    session.close()
                except Exception:  # noqa: BLE001
                    log.warning("关闭手动标零会话失败", exc_info=True)
            with self._lock:
                st = self._state
                st.update({"active": False, "holding": False, "manualAxis": None})
                if st.get("ok") is not None:
                    st["phase"] = "done" if st["ok"] else "failed"
                elif st.get("error") is not None:
                    st["phase"] = "failed"
                else:
                    st["cancelled"] = True
                    st["phase"] = "idle"
                st["rev"] = int(st.get("rev", 0)) + 1
                snapshot = copy.deepcopy(st)
                self._live = None
                if self._thread is threading.current_thread():
                    self._thread = None
            ready.set()
            self._publish(snapshot)

    # ── 手动动作 ──
    def jog(self, direction: Any) -> Dict[str, Any]:
        try:
            value = int(direction)
        except (TypeError, ValueError):
            raise ZeroingError("invalid_direction", "点动方向需为 -1、0 或 1。",
                               message_en="Jog direction must be -1, 0 or 1.") from None
        if value not in (-1, 0, 1):
            raise ZeroingError("invalid_direction", "点动方向需为 -1、0 或 1。",
                               message_en="Jog direction must be -1, 0 or 1.")
        with self._lock:
            session = self._live
            st = self._state
            ok = (session is not None and st.get("active")
                  and st.get("mode") == "manual"
                  and st.get("manualAxis") is not None
                  and st.get("phase") == "manual")
        if ok:
            try:
                session.manual_set_jog(value)
            except Exception as exc:  # noqa: BLE001
                raise _to_daemon_error(exc) from None
        return self.status()

    def manual_write(self) -> Dict[str, Any]:
        with self._lock:
            st = self._state
            if not (st.get("active") and st.get("mode") == "manual"
                    and st.get("manualAxis") is not None
                    and st.get("phase") == "manual"):
                raise ZeroingError("not_manual", "当前不在手动标零状态。",
                                   message_en="Manual zeroing is not active.")
            if self._pending_write is not None:
                raise ZeroingError("busy", "写入零点正在进行中。",
                                   message_en="A zero write is already in progress.")
            req: Dict[str, Any] = {
                "event": threading.Event(), "result": None, "error": None}
            self._pending_write = req
        if not req["event"].wait(timeout=self._write_timeout_s):
            raise ZeroingError(
                "timeout", "写入零点超时。",
                message_en="Writing the zero timed out.")
        if req.get("error") is not None:
            raise req["error"]
        return self.status()

    def manual_cancel(self) -> Dict[str, Any]:
        with self._lock:
            if not (self._state.get("active")
                    and self._state.get("mode") == "manual"):
                return self.status()
            self._stop_req.set()
            thread = self._thread
        self._join(thread)
        return self.status()

    # ── 停止 / 清理 ──
    def request_stop(self) -> None:
        with self._lock:
            self._stop_req.set()

    def _join(self, thread: Optional[threading.Thread]) -> bool:
        if thread is None or thread is threading.current_thread():
            return True
        thread.join(timeout=self._stop_wait_s)
        return not thread.is_alive()

    def wait_stopped(self, timeout: Optional[float] = None) -> bool:
        with self._lock:
            thread = self._thread
        if thread is None or thread is threading.current_thread():
            return True
        if timeout is None:
            timeout = self._stop_wait_s
        thread.join(timeout=timeout)
        return not thread.is_alive()

    def stop(self) -> Dict[str, Any]:
        with self._lock:
            self._stop_req.set()
            thread = self._thread
        if not self._join(thread):
            raise ZeroingError(
                "stop_timeout", "停止标零超时，请使用急停或失能。",
                message_en="Stopping zeroing timed out; use STOP or Disable.")
        return self.status()

    def reset(self) -> None:
        """Forget the last result after a disconnect / new connection."""
        self.request_stop()
        self.wait_stopped(timeout=1.0)
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            rev = int(self._state.get("rev", 0)) + 1
            self._state = _initial_state()
            self._state["rev"] = rev
            snapshot = copy.deepcopy(self._state)
        self._publish(snapshot)


def _safe_snapshot(session: Any) -> Dict[str, Any]:
    try:
        snap = session.snapshot()
        return snap if isinstance(snap, dict) else {}
    except Exception:  # noqa: BLE001
        return {}
