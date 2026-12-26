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
from litearm_auto_zero.constants import DEFAULT_AXES, HOLD_GAIN, STOPS

from . import zeroing_limits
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


def _speed_options(v_seek: Optional[Any]) -> ZeroingOptions:
    """Validate an optional seek/jog speed (rad/s) into library options."""
    if v_seek is None or v_seek == "":
        return ZeroingOptions()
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
    return ZeroingOptions(v_seek=speed)


def _limits_error(axes: List[int]) -> ZeroingError:
    names = "、".join(f"J{a}" for a in axes) or "部分关节"
    names_en = ", ".join(f"J{a}" for a in axes) or "some joints"
    return ZeroingError(
        "limits_restore_failed",
        f"固件 RAM 软限位恢复未确认（{names}）。已阻止运动接管和新的标零；"
        f"可停止或失能后断电重启恢复。",
        message_en=(
            f"Firmware RAM soft-limit restore is unconfirmed ({names_en}). "
            f"Motion takeover and new zeroing are blocked; stop or disable the "
            f"arm and power-cycle to recover."
        ),
        detail={"axes": list(axes)},
    )


def _pending_restore_joints(link: Any) -> List[int]:
    pending = getattr(link, "pending_restore", None)
    if not callable(pending):
        return []
    try:
        return sorted({int(j) for j in pending() or []})
    except Exception:  # noqa: BLE001
        log.warning("读取软限位待恢复记录失败", exc_info=True)
        return []


def _orig_limits_for(session: Any, joints: List[int]) -> Dict[int, tuple]:
    link = getattr(session, "link", None)
    orig = getattr(link, "_orig_limits", None)
    out: Dict[int, tuple] = {}
    if not isinstance(orig, dict):
        return out
    for joint in joints:
        pair = orig.get(joint - 1)
        if isinstance(pair, (tuple, list)) and len(pair) == 2:
            out[int(joint)] = (float(pair[0]), float(pair[1]))
    return out


def _restore_limits_for_hold(session: Any) -> List[int]:
    """Put the original RAM soft limits back while the arm is only being held.

    Other pages (control soft limits, tuning reads) see the real limits and the
    firmware keeps protecting the held arm with them between zeroing jobs.
    Returns the joint numbers whose restore is unconfirmed.
    """
    link = getattr(session, "link", None)
    restore = getattr(link, "restore_limits", None)
    if not callable(restore):
        return []
    orig = getattr(link, "_orig_limits", None)
    outside = []
    q = _safe_snapshot(session).get("q")
    if isinstance(orig, dict) and isinstance(q, dict) and q:
        # 写零后 q 可能落在原限位边界外一点 (如 J4 的 +1° 上限 vs 0.02 rad
        # 验收容差): 此时恢复限位会被固件判越限, 保持放宽状态更安全。
        outside = [
            idx for idx, (lo, hi) in orig.items()
            if idx + 1 in q and not (lo <= q[idx + 1] <= hi)
        ]
        if outside:
            log.warning(
                "保持时 q 超出原软限位, 暂不恢复软限位: %s",
                ", ".join(f"J{idx + 1}={q[idx + 1]:+.4f}" for idx in outside))
    # FirmwareLink restores all entries in its zero-based pending set.
    # Exclude deferred axes only for this call, even if the transport raises.
    pending = getattr(link, "_widened", None)
    if outside and not isinstance(pending, set):
        return sorted(set(_pending_restore_joints(link)) | {i + 1 for i in outside})
    if outside:
        pending.difference_update(outside)
    try:
        failed = restore() if not outside or pending else []
    except Exception:  # noqa: BLE001
        log.warning("恢复标零会话软限位失败", exc_info=True)
        failed = None
    finally:
        if outside:
            pending.update(outside)
    return sorted(set(_pending_restore_joints(link)) | set(failed or [])
                  | {i + 1 for i in outside})


def _widen_limits_for_job(session: Any) -> None:
    """Re-widen the RAM soft limits before reusing a held session for a job.

    Holding restores the limits after every job; seeking hard stops needs the
    widened window again.  The library exposes ``restore_limits`` publicly but
    its widening step as ``FirmwareLink._widen_limits``.
    """
    link = getattr(session, "link", None)
    widen = getattr(link, "_widen_limits", None)
    if not callable(widen):
        return
    if getattr(link, "_widened", None):
        return
    widen()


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
        #: Open zeroing-library session kept alive while the arm is held, so the
        #: operator can chain auto → manual → auto → home without disabling the arm
        #: (the original zeroing tool stays in its holding session the same way).
        self._live_session: Any = None
        self._live: Any = None
        self._manual_speed = AUTO_SPEED_MIN
        self._stop_req = threading.Event()
        self._pending_write: Optional[Dict[str, Any]] = None
        #: 未确认恢复 RAM 软限位的关节号；非 None 时阻止运动接管与新标零。
        self._limits_fault: Optional[List[int]] = None
        self._limits_fault_orig: Dict[int, tuple] = {}
        self._limits_path = None
        self._check_unidentified = False

    # ── 对外状态 ──
    def status(self) -> Dict[str, Any]:
        with self._lock:
            return copy.deepcopy(self._state)

    def _job_running_locked(self) -> bool:
        """True only while a zeroing job thread is driving the arm.

        Being left in the holding state after a job is **not** motion: the arm
        is stationary at the new zero, so reads and other commands must not be
        refused as ``motionBusy``.
        """
        thread = self._thread
        if thread is not None and thread.is_alive():
            return True
        return (bool(self._state.get("active"))
                and not bool(self._state.get("holding")))

    def busy(self) -> bool:
        with self._lock:
            return self._job_running_locked()

    def holding(self) -> bool:
        """An idle zeroing session is alive and holding the arm between jobs."""
        with self._lock:
            return (self._live_session is not None
                    and not self._job_running_locked())

    def limits_fault(self) -> bool:
        """A RAM soft-limit restore is unconfirmed (blocks motion and new zeroing)."""
        with self._lock:
            return self._limits_fault is not None

    def limits_error(self) -> ZeroingError:
        with self._lock:
            return _limits_error(list(self._limits_fault or []))

    def _set_limits_fault(self, axes: List[int],
                          orig: Optional[Dict[int, tuple]] = None) -> None:
        axes = sorted({int(a) for a in axes})
        with self._lock:
            self._limits_fault = axes
            if orig is not None:
                self._limits_fault_orig = dict(orig)
            self._state["error"] = _error_dict(_limits_error(axes))
            self._state["rev"] = int(self._state.get("rev", 0)) + 1

    def _clear_limits_fault(self) -> None:
        with self._lock:
            if self._limits_fault is None:
                return
            self._limits_fault = None
            self._limits_fault_orig = {}
            err = self._state.get("error")
            if isinstance(err, dict) and err.get("reason") == "limits_restore_failed":
                self._state["error"] = None
            self._state["rev"] = int(self._state.get("rev", 0)) + 1

    def load_limits(self, serial: Optional[str]) -> None:
        """Install the recovery guard before accepting commands on a new arm."""
        path = zeroing_limits.record_path(serial)
        if self._limits_path != path or self._check_unidentified:
            self._clear_limits_fault()
        self._limits_path = path
        self._check_unidentified = False
        try:
            saved = zeroing_limits.load(path)
            # Serial enumeration may fail on either side of a restart.
            # Check for widened axes without consuming another arm's record.
            if not saved and not self.limits_fault():
                unknown = zeroing_limits.record_path(None)
                if (unknown.exists() if serial else any(path.parent.glob("*.json"))):
                    self._check_unidentified = True
                    self._set_limits_fault(list(range(1, 8)), {})
        except Exception:
            log.exception("Cannot read zeroing recovery record")
            self._set_limits_fault(list(range(1, 8)), {})
            return
        if saved:
            self._set_limits_fault(list(saved), saved)

    def _record_restore(self, session, pending):
        orig = _orig_limits_for(session, pending)
        if pending:
            self._set_limits_fault(pending, orig)
        else:
            self._clear_limits_fault()
        if self._limits_path and len(orig) == len(pending):
            try:
                zeroing_limits.save(self._limits_path, orig)
            except OSError:
                log.exception("Keeping previous zeroing recovery record")

    def verify_restore(self, arm: Any) -> bool:
        """Re-check a preserved limits fault on a connected arm and clear it if restored.

        Reads the current limits without writing anything; a mismatch keeps the fault.
        """
        with self._lock:
            axes = list(self._limits_fault or [])
            orig = dict(self._limits_fault_orig)
        if not axes or arm is None:
            return False
        for joint in axes:
            pair = orig.get(joint)
            try:
                lo, hi = zeroing_limits.read_pair(arm, joint)
            except Exception:
                return False
            if self._check_unidentified:
                continue
            if pair is None or abs(lo - pair[0]) > 1e-3 or abs(hi - pair[1]) > 1e-3:
                return False
        if self._limits_path and not self._check_unidentified:
            try:
                zeroing_limits.save(self._limits_path, {})
            except OSError:
                log.exception("Cannot clear zeroing recovery record")
                return False
        self._check_unidentified = False
        self._clear_limits_fault()
        self._update()
        return True

    def _fault_error_dict(self) -> Optional[Dict[str, Any]]:
        with self._lock:
            axes = self._limits_fault
        return _error_dict(_limits_error(list(axes))) if axes is not None else None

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
        elif mode == "home":
            self._state.update({
                "active": True, "phase": "homing", "mode": "home",
                "axis": None, "side": None, "index": None,
                "total": len(axes or []), "axes": list(axes or []), "q": None,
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

    # ── 标零会话（保持期间常驻，自动/手动/回零可连续进行） ──
    def _open_session(self, arm: Any, options: ZeroingOptions,
                      stop_req: threading.Event) -> Any:
        with self._lock:
            live = self._live_session
        if self._limits_path:
            # Both open() and a reused hold can widen all seven axes.
            baseline = {j: zeroing_limits.read_pair(arm, j) for j in range(1, 8)}
            zeroing_limits.save(self._limits_path, baseline)
        if live is not None:
            live.stop_event = stop_req
            bus = getattr(live, "bus", None)
            if bus is not None:
                bus.stop_event = stop_req
            _widen_limits_for_job(live)
            return live
        session = self._session_factory(
            arm, options=options, stop_event=stop_req,
            on_event=self._on_event, log=self._log)
        with self._lock:
            self._live_session = session
            self._live = session
        try:
            session.open(disable_if_enabled=True)
        except Exception:
            self._close_session()
            raise
        return session

    def _close_session(self) -> None:
        with self._lock:
            session, self._live_session = self._live_session, None
            self._live = None
        if session is not None:
            try:
                session.close()
            except Exception:  # noqa: BLE001
                log.warning("关闭标零会话失败", exc_info=True)
            link = getattr(session, "link", None)
            pending = _pending_restore_joints(link)
            self._record_restore(session, pending)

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
        options = _speed_options(v_seek)
        err = self._precheck_error()
        if err is not None:
            raise err
        if self.limits_fault():
            raise self.limits_error()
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
        keep = False
        try:
            session = self._open_session(arm, options, stop_req)
            ready.set()
            results = session.auto_zero(axes, options=options)
            snap = _safe_snapshot(session)
            holding = bool(snap.get("controlling"))
            ok = (len(results) == len(axes)
                  and all(getattr(r, "status", "") == "written" for r in results))
            if holding:
                self._record_restore(session, _restore_limits_for_hold(session))
            keep = holding
            self._update(
                results=[_axis_result(r) for r in results],
                ok=ok, holding=holding, cancelled=False,
                error=self._fault_error_dict(),
                manualAxis=None,
                phase="holding" if holding else ("done" if ok else "failed"),
            )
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
            if not keep:
                self._close_session()
            with self._lock:
                st = self._state
                st.update({"active": keep, "holding": keep,
                           "manualAxis": None})
                if keep:
                    st["phase"] = "holding"
                elif st.get("ok") is None and st.get("error") is None:
                    st["phase"] = "idle"
                elif st.get("ok") is not None:
                    st["phase"] = "done" if st["ok"] else "failed"
                elif st.get("error") is not None:
                    st["phase"] = "failed"
                st["rev"] = int(st.get("rev", 0)) + 1
                snapshot = copy.deepcopy(st)
                if self._thread is threading.current_thread():
                    self._thread = None
            ready.set()
            self._publish(snapshot)

    # ── 手动标零 ──
    def start_manual(self, axis: Any,
                     v_seek: Optional[Any] = None) -> Dict[str, Any]:
        try:
            axis_i = int(axis)
        except (TypeError, ValueError):
            raise ZeroingError("invalid_axis", "关节号需为 1..7。",
                               message_en="Joint must be 1..7.") from None
        if axis_i not in range(1, 8):
            raise ZeroingError("invalid_axis", "关节号需为 1..7。",
                               message_en="Joint must be 1..7.")
        options = _speed_options(v_seek)
        err = self._precheck_error()
        if err is not None:
            raise err
        if self.limits_fault():
            raise self.limits_error()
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
                args=(arm, axis_i, options, stop_req, ready, box),
                name="litearm-zero-manual", daemon=True)
            self._thread = thread
            thread.start()
        self._publish(snapshot)
        return self._await_ready(ready, box, stop_req)

    def _manual_main(self, arm: Any, axis: int, options: ZeroingOptions,
                     stop_req: threading.Event, ready: threading.Event,
                     box: Dict[str, Any]) -> None:
        session = None
        keep = False
        try:
            session = self._open_session(arm, options, stop_req)
            session.manual_begin(axis)
            self._manual_speed = options.v_seek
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
                        if holding:
                            self._record_restore(session, _restore_limits_for_hold(session))
                        keep = holding
                        self._update(
                            results=[result], ok=ok, holding=holding,
                            error=self._fault_error_dict(), manualAxis=None,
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
                        self._update(ok=False, error=_error_dict(err),
                                     manualAxis=None, holding=False,
                                     phase="failed")
                    finally:
                        req["event"].set()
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
            if not keep:
                self._close_session()
            with self._lock:
                st = self._state
                st.update({"active": keep, "holding": keep,
                           "manualAxis": None})
                if keep:
                    st["phase"] = "holding"
                elif st.get("ok") is not None:
                    st["phase"] = "done" if st["ok"] else "failed"
                elif st.get("error") is not None:
                    st["phase"] = "failed"
                else:
                    st["cancelled"] = True
                    st["phase"] = "idle"
                st["rev"] = int(st.get("rev", 0)) + 1
                snapshot = copy.deepcopy(st)
                if self._thread is threading.current_thread():
                    self._thread = None
            ready.set()
            self._publish(snapshot)

    # ── 整臂回零（原工具的 [H]：以当前速度把整臂移回 0 rad 并保持） ──
    def home(self, v_seek: Optional[Any] = None) -> Dict[str, Any]:
        options = _speed_options(v_seek)
        err = self._precheck_error()
        if err is not None:
            raise err
        if self.limits_fault():
            raise self.limits_error()
        arm = self._session.zeroing_arm()
        if arm is None:
            raise ZeroingError("not_connected", "机械臂未连接。",
                               message_en="The arm is not connected.")
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                raise ZeroingError("busy", "标零作业正在进行中。",
                                   message_en="A zeroing job is already running.")
            snapshot = self._make_state_locked(
                mode="home", axes=list(DEFAULT_AXES), axis=None)
            stop_req = self._stop_req
            ready = threading.Event()
            box: Dict[str, Any] = {}
            thread = threading.Thread(
                target=self._home_main,
                args=(arm, options, stop_req, ready, box),
                name="litearm-zero-home", daemon=True)
            self._thread = thread
            thread.start()
        self._publish(snapshot)
        return self._await_ready(ready, box, stop_req)

    def _home_main(self, arm: Any, options: ZeroingOptions,
                   stop_req: threading.Event, ready: threading.Event,
                   box: Dict[str, Any]) -> None:
        session = None
        keep = False
        try:
            session = self._open_session(arm, options, stop_req)
            bus = getattr(session, "bus", None)
            if bus is None:
                raise ZeroingError("not_open", "标零会话尚未打开。",
                                   message_en="The zeroing session is not open.")
            if not getattr(bus, "controlling", False):
                if not bus.ensure_enabled():
                    raise ZeroingError("enable_failed",
                                       "整臂使能失败，无法开始回零。",
                                       message_en="The arm could not be enabled.")
            out = []
            for esc in bus.ids:
                q = bus.q.get(esc)
                if q is None:
                    continue
                lo, hi = STOPS[esc]
                if q < lo - 0.2 or q > hi + 0.2:
                    out.append((esc, q, lo, hi))
            if out:
                zh = "；".join(f"J{e} q={q:+.3f} 超出软限 [{lo:+.3f},{hi:+.3f}]"
                              for e, q, lo, hi in out)
                en = "; ".join(f"J{e} q={q:+.3f} outside soft limits "
                               f"[{lo:+.3f},{hi:+.3f}]"
                               for e, q, lo, hi in out)
                raise ZeroingError(
                    "out_of_range",
                    f"无法回零：{zh}。请先手动把该轴移回行程，或对该轴单独手动标零。",
                    message_en=(f"Cannot go home: {en}. Move the joint back "
                                f"into range or zero it manually first."))
            ready.set()
            targets = {esc: bus.q.get(esc, 0.0) for esc in bus.ids}
            t_prev = time.monotonic()
            while True:
                bus.check_stop()
                now = time.monotonic()
                dt = min(max(now - t_prev, 0.0), 0.05)
                t_prev = now
                done = True
                for esc in bus.ids:
                    step = options.v_seek * dt
                    d = -targets[esc]
                    targets[esc] += max(-step, min(step, d))
                    if abs(targets[esc]) > 1e-3:
                        done = False
                bus.poll(0)
                bus.check_fresh()
                for esc in bus.ids:
                    kp, kd = HOLD_GAIN[esc]
                    bus.send_mit(esc, targets[esc], 0.0, kp, kd, 0.0)
                if done:
                    break
                time.sleep(0.01)
            for esc in bus.ids:
                bus.hold_targets[esc] = 0.0
            self._record_restore(session, _restore_limits_for_hold(session))
            keep = True
            self._update(ok=None, error=self._fault_error_dict(), holding=True,
                         cancelled=False, phase="holding")
        except ZeroingCancelled:
            self._update(cancelled=True, phase="idle")
        except Exception as exc:  # noqa: BLE001
            err = exc if isinstance(exc, ZeroingError) else _to_daemon_error(exc)
            if not ready.is_set():
                box["error"] = err
                ready.set()
            self._update(ok=False, error=_error_dict(err), cancelled=False,
                         phase="failed")
        finally:
            if not keep:
                self._close_session()
            with self._lock:
                st = self._state
                st.update({"active": False, "holding": keep,
                           "manualAxis": None})
                if keep:
                    st["phase"] = "holding"
                elif st.get("cancelled"):
                    st["phase"] = "idle"
                elif st.get("error") is not None:
                    st["phase"] = "failed"
                else:
                    st["phase"] = "idle"
                st["rev"] = int(st.get("rev", 0)) + 1
                snapshot = copy.deepcopy(st)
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
                session.manual_set_jog(value, speed=self._manual_speed)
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

    def _publish_released(self) -> None:
        with self._lock:
            st = self._state
            st.update({"active": False, "holding": False, "manualAxis": None})
            if st.get("ok") is not None:
                st["phase"] = "done" if st["ok"] else "failed"
            elif st.get("error") is not None:
                st["phase"] = "failed"
            else:
                st["phase"] = "idle"
            st["rev"] = int(st.get("rev", 0)) + 1
            snapshot = copy.deepcopy(st)
        self._publish(snapshot)

    def release_hold(self, *, disable: bool = True) -> bool:
        """End an idle holding session so another command can take over.

        Returns ``False`` when nothing is held or a job thread is still
        running.  ``disable=False`` stops the hold stream and restores the RAM
        soft limits without sending ``disable``: used when the caller is about
        to drive the arm itself (motion hand-off) or has already sent an
        energy-down command.
        """
        with self._lock:
            session = self._live_session
            thread = self._thread
        if session is None or (thread is not None and thread.is_alive()):
            return False
        if not disable and self.limits_fault():
            # 软限位恢复未确认：保持会话继续持有机械臂，拒绝交给运动命令
            raise self.limits_error()
        if not disable:
            bus = getattr(session, "bus", None)
            stop = getattr(bus, "stop", None)
            if callable(stop):
                try:
                    stop()
                except Exception:  # noqa: BLE001 - 关流失败仍继续关会话
                    log.warning("停止标零保持流失败", exc_info=True)
            try:
                if bus is not None:
                    bus.controlling = False
            except Exception:  # noqa: BLE001
                log.debug("清除标零保持标志失败", exc_info=True)
        self._close_session()
        self._publish_released()
        if not disable and self.limits_fault():
            raise self.limits_error()
        return True

    def abort_holding(self) -> None:
        """Clean up an idle holding session after STOP/disable or link loss.

        A running job thread is only asked to stop; it closes its own session
        when it unwinds.  The arm was already energy-downed or is unreachable,
        so no extra ``disable`` is sent.
        """
        with self._lock:
            self._stop_req.set()
            thread = self._thread
        if thread is not None and thread.is_alive():
            return
        if self._live_session is not None:
            try:
                self.release_hold(disable=False)
            except ZeroingError:
                # 恢复未确认已记录故障；停止/失能仍必须收掉保持会话
                self._close_session()
                self._publish_released()

    def stop(self) -> Dict[str, Any]:
        with self._lock:
            self._stop_req.set()
            thread = self._thread
        if not self._join(thread):
            raise ZeroingError(
                "stop_timeout", "停止标零超时，请使用急停或失能。",
                message_en="Stopping zeroing timed out; use STOP or Disable.")
        # 保持期间没有作业线程，也要在这里关掉常驻会话（失能整臂并恢复软限）。
        self._close_session()
        self._publish_released()
        return self.status()

    def reset(self) -> None:
        """Forget the last result after a disconnect / new connection."""
        self.request_stop()
        self.wait_stopped(timeout=1.0)
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
        self._close_session()
        with self._lock:
            fault = list(self._limits_fault) if self._limits_fault is not None else None
            rev = int(self._state.get("rev", 0)) + 1
            self._state = _initial_state()
            if fault is not None:
                self._state["error"] = _error_dict(_limits_error(fault))
            self._state["rev"] = rev
            snapshot = copy.deepcopy(self._state)
        self._publish(snapshot)


def _safe_snapshot(session: Any) -> Dict[str, Any]:
    try:
        snap = session.snapshot()
        return snap if isinstance(snap, dict) else {}
    except Exception:  # noqa: BLE001
        return {}
