"""关节点动：daemon 侧 100Hz joint_follow 伺服流。"""
from __future__ import annotations

import logging
import math
import threading
import time
from typing import Any, Callable, Dict, Optional, Sequence, Tuple

import litearm

from .errors import JointJogError
from .trajectory_replay import (
    TRAJECTORY_FAULT_CHECK_EVERY,
    TRAJECTORY_KD,
    TRAJECTORY_KP,
    TRAJECTORY_STREAM_RATE_HZ,
)

log = logging.getLogger("litearm_studio_daemon.joint_jog")

#: 与前端 JOINT_JOG_SPEED、session.MOVEJ_SPEED_LIMIT_RAD_S 同口径。
JOG_MAX_SPEED_FACTOR = 0.1
JOG_SPEED_LIMIT_RAD_S = 1.75
#: 起步斜坡时长 (秒)；松手立即停，不再前进。
JOG_RAMP_S = 0.2
#: 单拍积分步长上限 (秒)：调度卡顿时不把目标一次推出去很远。
JOG_MAX_DT_S = 0.05
JOG_STOP_WAIT_S = 15.0

_JOINT_FOLLOW_REJECT_TEXT = {
    0x00: "固件不支持 joint_follow (请升级固件)",
    0x03: "机械臂未使能或处于急停锁存，无法点动",
    0x04: "零重力拖动示教进行中，无法点动 —— 请先退出拖动示教",
    0x06: "掉线刚性持位锁存中，无法点动",
}


def _field(state: Any, name: str, default: Any = None) -> Any:
    if state is None:
        return default
    return state.get(name, default) if isinstance(state, dict) else getattr(state, name, default)


def _flag(state: Any, name: str, default: bool) -> bool:
    val = _field(state, name, None)
    return default if val is None else bool(val)


def validate_params(p: Any, *, n_joints: int) -> Tuple[int, int, float]:
    if not isinstance(p, dict):
        raise ValueError("joint_jog_start 参数需是对象")
    joint = p.get("joint")
    if isinstance(joint, bool) or not isinstance(joint, int):
        raise ValueError("joint 需是整数 (0 基关节号)")
    if n_joints > 0 and not 0 <= joint < n_joints:
        raise ValueError(f"joint 超出范围 0..{n_joints - 1}")
    sign = p.get("sign")
    if isinstance(sign, bool) or sign not in (1, -1):
        raise ValueError("sign 需为 1 或 -1")
    speed = p.get("speed", JOG_MAX_SPEED_FACTOR)
    if (isinstance(speed, bool) or not isinstance(speed, (int, float))
            or not math.isfinite(float(speed))
            or not 0.0 < float(speed) <= JOG_MAX_SPEED_FACTOR):
        raise ValueError(f"speed 需在 (0, {JOG_MAX_SPEED_FACTOR}] 内")
    return joint, int(sign), float(speed)


def check_preconditions(state: Any, *, zero_g_active: bool) -> None:
    if state is not None:
        enabled = _field(state, "enabled", None)
        if enabled is not None and not bool(enabled):
            raise JointJogError("机械臂未使能，无法点动")
        if _flag(state, "faulted", False):
            raise JointJogError("机械臂处于故障状态，无法点动")
    if zero_g_active:
        message = "零重力拖动示教进行中，无法点动 —— 请先退出拖动示教"
        zero_g_cls = getattr(litearm, "ZeroGActiveError", None)
        if zero_g_cls is not None:
            raise zero_g_cls(message)
        raise JointJogError(message)


def read_joint_limits(arm: Any, joint: int) -> Optional[Tuple[float, float]]:
    try:
        msg = arm.params.get_joint_param(joint)
        jp = getattr(msg, "value", msg)
        lo, hi = float(jp.q_min), float(jp.q_max)
        if math.isfinite(lo) and math.isfinite(hi) and lo < hi:
            return lo, hi
    except Exception:  # noqa: BLE001 - 读不到限位时交给固件钳位
        log.warning("读取关节 %d 软限位失败，由固件钳位", joint + 1, exc_info=True)
    return None


def at_limit(q: Sequence[float], joint: int, sign: int,
             q_min: Optional[float], q_max: Optional[float]) -> bool:
    if sign > 0 and q_max is not None and float(q[joint]) >= q_max - 1e-6:
        return True
    if sign < 0 and q_min is not None and float(q[joint]) <= q_min + 1e-6:
        return True
    return False


def acquire_motion_lock(arm: Any, cancelled: Callable[[], bool]) -> Optional[Any]:
    """等 SDK 正向运动锁 (RLock) 释放，等待期间可被 cancel 打断。

    返回已持有的锁 (调用方必须 release)；无锁的假臂返回 `None` 且无法打断等待。
    """
    target = getattr(arm, "_motion_serial", None)
    if not isinstance(target, type(threading.RLock())):
        if cancelled():
            raise Cancelled
        return None
    while not cancelled():
        if target.acquire(timeout=0.02):
            return target
    raise Cancelled


class Cancelled(Exception):
    pass


def state_allows_hold(state: Any) -> bool:
    return (not _flag(state, "faulted", False)
            and _flag(state, "enabled", True))


def wrap_stream_error(exc: BaseException) -> BaseException:
    if isinstance(exc, JointJogError):
        return exc
    if isinstance(exc, (litearm.TransportError, litearm.MotionTimeoutError)):
        return exc
    cmd = getattr(exc, "cmd", None)
    code = getattr(exc, "code", None)
    if cmd == 0x08 and isinstance(code, int) and code in _JOINT_FOLLOW_REJECT_TEXT:
        return JointJogError(_JOINT_FOLLOW_REJECT_TEXT[code], cause=exc)
    if isinstance(exc, litearm.CommandRejectedError):
        return JointJogError(f"控制器拒绝了关节点动: {exc}", cause=exc)
    return JointJogError(f"关节点动失败: {type(exc).__name__}: {exc}", cause=exc)


def stream_joint_jog(
    arm: Any,
    q0: Sequence[float],
    *,
    joint: int,
    sign: int,
    speed: float,
    q_min: Optional[float] = None,
    q_max: Optional[float] = None,
    stop_event: Optional[Any] = None,
    get_state: Optional[Callable[[], Any]] = None,
    rate_hz: float = TRAJECTORY_STREAM_RATE_HZ,
    kp: float = TRAJECTORY_KP,
    kd: float = TRAJECTORY_KD,
    clock: Callable[[], float] = time.monotonic,
    sleep: Optional[Callable[[float], None]] = None,
    fault_check_every: int = TRAJECTORY_FAULT_CHECK_EVERY,
) -> Dict[str, Any]:
    q = [float(v) for v in q0]
    n = len(q)
    if not 0 <= joint < n:
        raise ValueError("joint out of range")
    zeros = [0.0] * n
    kp_all = [float(kp)] * n
    kd_all = [float(kd)] * n
    period = 1.0 / float(rate_hz)
    v_max = float(speed) * JOG_SPEED_LIMIT_RAD_S
    accel = v_max / JOG_RAMP_S
    v = 0.0
    frames = 0
    limited = False
    start = clock()
    t_prev = start
    deadline = start

    def stopping() -> bool:
        return stop_event is not None and stop_event.is_set()

    def send() -> None:
        nonlocal frames
        dq = list(zeros)
        dq[joint] = v
        arm.joint_follow(list(q), dq, list(kp_all), list(kd_all))
        frames += 1

    result = {"frames": 0, "elapsedMs": 0, "limited": False, "q": q}
    if at_limit(q, joint, sign, q_min, q_max):
        result["limited"] = True
        return result

    while True:
        if stopping():
            break
        now = clock()
        dt = min(max(now - t_prev, 0.0), JOG_MAX_DT_S)
        t_prev = now
        target_v = sign * v_max
        dv = max(-accel * dt, min(accel * dt, target_v - v))
        v += dv
        qj = q[joint] + v * dt
        if sign > 0 and q_max is not None and qj >= q_max:
            qj = q_max
            limited = True
        elif sign < 0 and q_min is not None and qj <= q_min:
            qj = q_min
            limited = True
        q[joint] = qj
        if limited:
            v = 0.0
        send()
        if fault_check_every and frames % fault_check_every == 0 and get_state is not None:
            st = get_state()
            if _flag(st, "faulted", False):
                detail = _field(st, "fault_detail", "") or ""
                raise JointJogError(
                    "关节点动中机械臂报故障" + (f": {detail}" if detail else ""))
            if not _flag(st, "enabled", True):
                raise JointJogError("关节点动中机械臂失能")
        if limited:
            break
        deadline += period
        delay = deadline - clock()
        if delay > 0.0:
            if sleep is not None:
                sleep(delay)
            else:
                if stop_event is not None:
                    stop_event.wait(delay)
                else:
                    time.sleep(delay)
        else:
            deadline = clock()
    result["frames"] = frames
    result["elapsedMs"] = int(max(clock() - start, 0.0) * 1000)
    result["limited"] = limited
    return result
