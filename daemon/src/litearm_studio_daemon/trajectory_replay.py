"""示教轨迹回放 —— 100Hz `joint_follow` 流式跟踪。

旧的逐点 `movej` 回放有两个真问题 (PR #292 review):

* 每个采样点都要等 SDK `_arrive` 的 0.03 rad 到位门限, 而真机 J6 的稳态残差
  (重力下垂) 常落在 0.035–0.042 rad —— 轨迹必然在某个点卡满 15s 报
  `MotionTimeoutError` (实测稳定复现);
* 逐点阻塞下发把时间轴交给 SDK 的等待循环, 不是按记录时间戳回放。

这里照 `litearm-tool-trajectory` 的做法: 100Hz 调用 `Arm.joint_follow(q, dq, kp, kd)`,
在记录时间戳上做线性插值 (固件自己算重力/限位前馈), 开头一次 `movej_sync` 接近,
结尾一次 `movej` 保持; 不做逐点到位门限。本模块只放**纯**校验/插值/流式逻辑,
时钟、sleep、状态读取与进度回调全部可注入, 便于单测直接驱动。
"""
from __future__ import annotations

import bisect
import contextlib
import logging
import math
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, List, Optional, Sequence, Tuple

import litearm

from .errors import TrajectoryReplayError

log = logging.getLogger("litearm_studio_daemon.trajectory_replay")

#: 流式下发频率 —— `joint_follow` 的 fail-soft 看门狗是 0.1s, 100Hz 留 10 倍余量。
TRAJECTORY_STREAM_RATE_HZ = 100.0
#: `joint_follow` 的位置/速度增益 (逐关节常量)。
TRAJECTORY_KP = 30.0
TRAJECTORY_KD = 1.0
#: 接近起点与结尾保持的速度 (SDK `speed` 0..1)。
TRAJECTORY_APPROACH_SPEED = 0.5
TRAJECTORY_HOLD_SPEED = 0.3
#: 接近/保持超时后的稳态残差容忍 (rad) —— 略大于 SDK 0.03 rad 的到位门限,
#: 覆盖重力下垂造成的稳态误差; 超出才算真没到位。
TRAJECTORY_APPROACH_TOLERANCE_RAD = 0.10
TRAJECTORY_HOLD_TOLERANCE_RAD = 0.10
#: `trajectory_stop` 等回放结束的上限 (秒)。
TRAJECTORY_STOP_WAIT_S = 15.0
#: 服务层 (server.py) 在回放时长之外多留的等待余量 (秒)。
TRAJECTORY_TIMEOUT_HEADROOM_S = 60.0
#: 固件关节速度上限的最小值 (rad/s), 与 `session.MOVEJ_SPEED_LIMIT_RAD_S` 同口径。
TRAJECTORY_SPEED_LIMIT_RAD_S = 1.75
#: 采样点数量上限 —— 60000 ≈ 100Hz × 10 分钟。
TRAJECTORY_MIN_SAMPLES = 2
TRAJECTORY_MAX_SAMPLES = 60000
#: 回放倍率范围 (1.0 = 记录时节奏)。
TRAJECTORY_MIN_SPEED = 0.1
TRAJECTORY_MAX_SPEED = 2.0
#: 每 N 帧查一次缓存的故障位 (与参考实现同口径)。
TRAJECTORY_FAULT_CHECK_EVERY = 10
#: 接近/保持预算的下限与余量 (秒)。
TRAJECTORY_APPROACH_TIMEOUT_MIN_S = 1.5
TRAJECTORY_APPROACH_TIMEOUT_MARGIN_S = 1.5
TRAJECTORY_HOLD_TIMEOUT_MIN_S = 2.0
TRAJECTORY_HOLD_TIMEOUT_MARGIN_S = 1.5


@dataclass(frozen=True)
class TrajectorySample:
    """一个采样点: 记录时间 (秒)、关节角 (rad)、关节速度 (rad/s)。"""

    t: float
    q: Tuple[float, ...]
    dq: Tuple[float, ...]


@dataclass(frozen=True)
class TrajectoryPlan:
    """校验后的回放输入。"""

    samples: Tuple[TrajectorySample, ...]
    speed: float
    times: Tuple[float, ...]

    @property
    def total(self) -> int:
        return len(self.samples)

    @property
    def duration(self) -> float:
        return self.samples[-1].t - self.samples[0].t

    @property
    def joint_count(self) -> int:
        return len(self.samples[0].q)


# ---------------------------------------------------------------------- 状态读取

def _state_field(state: Any, name: str, default: Any = None) -> Any:
    """从 SDK `RobotState` 或测试桩的 dict 里读一个字段。"""
    if state is None:
        return default
    if isinstance(state, dict):
        return state.get(name, default)
    return getattr(state, name, default)


def state_q(state: Any) -> Optional[List[float]]:
    """最近状态里的关节角 (有限数值的列表); 读不到/格式不对返回 `None`。"""
    q = _state_field(state, "q")
    if not isinstance(q, (list, tuple)) or not q:
        return None
    out: List[float] = []
    for v in q:
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            return None
        f = float(v)
        if not math.isfinite(f):
            return None
        out.append(f)
    return out


def _state_q(state: Any, n: int) -> Optional[List[float]]:
    q = state_q(state)
    if q is None or len(q) != n:
        return None
    return q


def _state_flag(state: Any, name: str, default: bool = False) -> bool:
    val = _state_field(state, name, None)
    if val is None:
        return bool(default)
    return bool(val)


def _state_enabled_ok(state: Any) -> bool:
    """接近/保持超时容忍里的「使能」判据。

    缺字段的测试桩按使能处理 (真 SDK 状态帧一定带 `enabled`, 缺失只会出现在测试桩里)。
    """
    return _state_flag(state, "enabled", default=True)


def _state_faulted(state: Any) -> bool:
    return _state_flag(state, "faulted", default=False)


# ---------------------------------------------------------------------- 参数校验

def _finite_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} 需数值")
    v = float(value)
    if not math.isfinite(v):
        raise ValueError(f"{label} 不能包含 NaN/Infinity (需有限数值)")
    return v


def validate_trajectory_params(params: Any, *, n_joints: int = 0) -> TrajectoryPlan:
    """校验 `trajectory_replay` 请求参数 → :class:`TrajectoryPlan`。

    一切校验都在**任何硬件动作之前**完成; 非法参数只抛中文 `ValueError`。
    """
    if not isinstance(params, dict):
        raise ValueError("trajectory_replay 需要 samples: [{t, q, dq}, …]")
    samples = params.get("samples")
    if not isinstance(samples, list):
        raise ValueError("trajectory_replay 需要 samples: [{t, q, dq}, …]")
    if len(samples) < TRAJECTORY_MIN_SAMPLES:
        raise ValueError(
            f"trajectory_replay 的 samples 至少需要 {TRAJECTORY_MIN_SAMPLES} 个采样点")
    if len(samples) > TRAJECTORY_MAX_SAMPLES:
        raise ValueError(
            f"trajectory_replay 的 samples 最多 {TRAJECTORY_MAX_SAMPLES} 个采样点 "
            f"(收到 {len(samples)})")

    speed_raw = params.get("speed")
    if speed_raw is None:
        speed = 1.0
    else:
        speed = _finite_number(speed_raw, "trajectory_replay 的 speed")
        if not (TRAJECTORY_MIN_SPEED <= speed <= TRAJECTORY_MAX_SPEED):
            raise ValueError(
                f"trajectory_replay 的 speed 需在 "
                f"{TRAJECTORY_MIN_SPEED:g}..{TRAJECTORY_MAX_SPEED:g}")

    out: List[TrajectorySample] = []
    prev_t: Optional[float] = None
    joint_n: Optional[int] = None
    for i, sample in enumerate(samples):
        if not isinstance(sample, dict):
            raise ValueError(f"samples[{i}] 需是对象 {{t, q, dq}}")
        if "t" not in sample:
            raise ValueError(f"samples[{i}].t 需数值")
        t = _finite_number(sample.get("t"), f"samples[{i}].t")
        if i == 0 and t < 0.0:
            raise ValueError("samples[0].t 需 >= 0")
        if prev_t is not None and not (t > prev_t):
            raise ValueError(
                f"samples[{i}].t 需严格递增 (前一点 t={prev_t:g}, 当前 {t:g})")
        q_raw = sample.get("q")
        dq_raw = sample.get("dq")
        if not isinstance(q_raw, (list, tuple)) or not q_raw:
            raise ValueError(f"samples[{i}].q 需是非空数值数组")
        if not isinstance(dq_raw, (list, tuple)) or not dq_raw:
            raise ValueError(f"samples[{i}].dq 需是非空数值数组")
        q = [_finite_number(v, f"samples[{i}].q[{j}]")
             for j, v in enumerate(q_raw)]
        dq = [_finite_number(v, f"samples[{i}].dq[{j}]")
              for j, v in enumerate(dq_raw)]
        if len(q) != len(dq):
            raise ValueError(
                f"samples[{i}] 的 q 与 dq 长度不一致 ({len(q)} vs {len(dq)})")
        if joint_n is None:
            joint_n = len(q)
            if n_joints > 0 and joint_n != n_joints:
                raise ValueError(
                    f"轨迹关节数 {joint_n} 与机械臂 {n_joints} 不一致")
        elif len(q) != joint_n:
            raise ValueError(
                f"samples[{i}] 的关节数 {len(q)} 与 samples[0] 的 {joint_n} 不一致")
        out.append(TrajectorySample(t=t, q=tuple(q), dq=tuple(dq)))
        prev_t = t

    return TrajectoryPlan(samples=tuple(out), speed=speed,
                          times=tuple(s.t for s in out))


def check_replay_preconditions(state: Any, *, zero_g_active: bool,
                               total: int) -> None:
    """回放前的会话状态检查 —— 不满足就抛 `TrajectoryReplayError` (`precondition`)。"""
    def _fail(message: str) -> None:
        raise TrajectoryReplayError(
            message, stage="precondition", sample_index=1,
            sample_total=int(total), elapsed_ms=0)

    if state is not None:
        enabled_val = _state_field(state, "enabled", None)
        if enabled_val is not None and not bool(enabled_val):
            _fail("机械臂未使能，无法回放轨迹")
        if _state_faulted(state):
            _fail("机械臂处于故障状态，无法回放轨迹")
    if zero_g_active:
        zero_g_cls = getattr(litearm, "ZeroGActiveError", None)
        message = "零重力保活进行中，无法回放轨迹 —— 请先退出拖动示教"
        if zero_g_cls is not None:
            raise zero_g_cls(message)
        _fail(message)


# ---------------------------------------------------------------------- 插值/节拍

def interpolate(times: Sequence[float],
                samples: Sequence[TrajectorySample],
                traj_t: float) -> Tuple[List[float], List[float]]:
    """在记录时间戳上线性插值 `q` 与 `dq`; 越界钳到首/末采样点。"""
    if traj_t <= times[0]:
        s = samples[0]
        return list(s.q), list(s.dq)
    if traj_t >= times[-1]:
        s = samples[-1]
        return list(s.q), list(s.dq)
    idx = bisect.bisect_right(times, traj_t) - 1
    idx = max(0, min(idx, len(samples) - 2))
    t0 = times[idx]
    t1 = times[idx + 1]
    span = t1 - t0
    frac = 0.0 if span <= 0.0 else (traj_t - t0) / span
    a = samples[idx]
    b = samples[idx + 1]
    q = [x + (y - x) * frac for x, y in zip(a.q, b.q)]
    dq = [x + (y - x) * frac for x, y in zip(a.dq, b.dq)]
    return q, dq


def sample_index_at(times: Sequence[float], traj_t: float, total: int) -> int:
    """当前轨迹时间对应的 1 基采样序号 (t <= traj_t 的采样点数, 夹在 1..total)。"""
    idx = bisect.bisect_right(times, traj_t)
    if idx < 1:
        return 1
    if idx > total:
        return total
    return int(idx)


def tick_count(duration_s: float, speed: float,
               rate_hz: float = TRAJECTORY_STREAM_RATE_HZ) -> int:
    """流式节拍总数 (含首末点), 与参考实现同一公式。"""
    return int(math.ceil(duration_s / speed * rate_hz - 1e-9)) + 1


# ---------------------------------------------------------------------- SDK 辅助

def _sdk_motion_lock(arm: Any) -> Any:
    """SDK 正向运动锁 (`Arm._motion_serial`), 没有就退化为空上下文。"""
    lock = getattr(arm, "_motion_serial", None)
    if lock is not None and isinstance(lock, type(threading.RLock())):
        return lock
    return contextlib.nullcontext()


@contextlib.contextmanager
def _exact_move_timeout(arm: Any, budget: float):
    """调用期间把 `arm.move_timeout` **精确**设为 `budget` (可高可低), 结束恢复原样。"""
    had = hasattr(arm, "move_timeout")
    prev = getattr(arm, "move_timeout", None)
    try:
        setattr(arm, "move_timeout", float(budget))
    except Exception:  # noqa: BLE001 - 某些测试假臂不允许写属性
        log.debug("无法写入假臂的 move_timeout (忽略)", exc_info=True)
        yield
        return
    try:
        yield
    finally:
        if had:
            try:
                setattr(arm, "move_timeout", prev)
            except Exception:  # noqa: BLE001
                pass
        else:
            try:
                delattr(arm, "move_timeout")
            except Exception:  # noqa: BLE001
                pass


def _latest_state(get_state: Optional[Callable[[], Any]]) -> Any:
    if get_state is None:
        return None
    try:
        return get_state()
    except Exception:  # noqa: BLE001 - 读不到缓存状态只按"无状态"处理
        return None


def _stop_requested(stop_event: Optional[threading.Event]) -> bool:
    return stop_event is not None and stop_event.is_set()


def _emit_progress(on_progress: Optional[Callable[[dict], None]],
                   frame: dict) -> None:
    if on_progress is None:
        return
    try:
        on_progress(frame)
    except Exception:  # noqa: BLE001 - 进度回调故障不许中断回放
        log.warning("轨迹回放进度回调抛出异常 (已忽略)", exc_info=True)


def _move_call(arm: Any, primary: str, fallback: str,
               q: Sequence[float], speed: float) -> None:
    mover = getattr(arm, primary, None) or getattr(arm, fallback, None)
    if mover is None:
        raise AttributeError(f"机械臂不支持 {primary}/{fallback}")
    mover(list(q), speed)


# ---------------------------------------------------------------------- 流式回放

def stream_trajectory(
    arm: Any,
    plan: TrajectoryPlan,
    *,
    stop_event: Optional[threading.Event] = None,
    get_state: Optional[Callable[[], Any]] = None,
    on_progress: Optional[Callable[[dict], None]] = None,
    clock: Optional[Callable[[], float]] = None,
    sleep: Optional[Callable[[float], None]] = None,
    rate_hz: float = TRAJECTORY_STREAM_RATE_HZ,
    kp: float = TRAJECTORY_KP,
    kd: float = TRAJECTORY_KD,
    approach_speed: float = TRAJECTORY_APPROACH_SPEED,
    hold_speed: float = TRAJECTORY_HOLD_SPEED,
    approach_tolerance_rad: float = TRAJECTORY_APPROACH_TOLERANCE_RAD,
    hold_tolerance_rad: float = TRAJECTORY_HOLD_TOLERANCE_RAD,
    fault_check_every: int = TRAJECTORY_FAULT_CHECK_EVERY,
) -> dict:
    """按 `plan` 流式驱动机械臂; 返回线上 `res.v` 形状的结果字典。

    顺序: (取消检查) → 接近 `movej_sync` → 100Hz `joint_follow` → 保持 `movej`。
    接近/流式阶段一旦报错就不再发保持 (避免掩盖故障或发不安全的目标)。
    `litearm.TransportError` 始终原样上抛 (让 `Session.execute` 记链路丢失)。
    """
    clock = time.monotonic if clock is None else clock
    sleep = time.sleep if sleep is None else sleep

    total = plan.total
    n = plan.joint_count
    first = plan.samples[0]
    last = plan.samples[-1]
    duration = plan.duration
    duration_ms = int(round(duration * 1000.0))
    speed = plan.speed
    times = plan.times

    def _progress(phase: str, current: int, elapsed_ms: int) -> None:
        _emit_progress(on_progress, {
            "t": "trajectory_progress",
            "phase": phase,
            "current": int(max(1, min(total, current))),
            "total": int(total),
            "elapsedMs": int(max(0, min(duration_ms, elapsed_ms))),
            "durationMs": int(duration_ms),
        })

    # 取消请求在接近开始之前就已置位 ⇒ 一个字节都不发, 也不做保持。
    if _stop_requested(stop_event):
        return {"frames": 0, "lateTicks": 0, "elapsedMs": 0,
                "interrupted": True, "total": int(total)}

    # ---- 接近起点 ----
    state = _latest_state(get_state)
    current_q = _state_q(state, n)
    if current_q is not None:
        travel = max(abs(a - b) for a, b in zip(current_q, first.q))
    else:
        # 没有状态帧可量行程: 按"当前姿态可能离首点快半个行程"保守估计
        # (`joint_move_timeout_s` 同一口径), 否则从远处接近会被 1.5s 下限误报超时。
        travel = max(abs(float(v)) for v in first.q) + math.pi
    approach_budget = max(
        TRAJECTORY_APPROACH_TIMEOUT_MIN_S,
        travel / (approach_speed * TRAJECTORY_SPEED_LIMIT_RAD_S)
        + TRAJECTORY_APPROACH_TIMEOUT_MARGIN_S)
    _progress("approach", 1, 0)
    try:
        with _sdk_motion_lock(arm):
            with _exact_move_timeout(arm, approach_budget):
                _move_call(arm, "movej_sync", "movej",
                           first.q, approach_speed)
    except litearm.TransportError:
        raise
    except litearm.MotionTimeoutError as exc:
        st = _latest_state(get_state)
        q_now = _state_q(st, n)
        residual = (max(abs(a - b) for a, b in zip(q_now, first.q))
                    if q_now is not None else float("inf"))
        if (st is not None and _state_enabled_ok(st) and not _state_faulted(st)
                and residual <= approach_tolerance_rad):
            # 稳态残差 (重力下垂) 超出 SDK 0.03 rad 门限但已到起点附近: 继续回放。
            log.info("接近起点超时但残差 %.3f rad <= %.2f, 继续回放",
                     residual, approach_tolerance_rad)
        else:
            raise TrajectoryReplayError(
                f"轨迹回放接近起点失败 (采样点 1/{total}): "
                f"{type(exc).__name__}: {exc}",
                stage="approach", sample_index=1, sample_total=total,
                elapsed_ms=0, cause=exc) from exc
    except Exception as exc:  # noqa: BLE001
        raise TrajectoryReplayError(
            f"轨迹回放接近起点失败 (采样点 1/{total}): "
            f"{type(exc).__name__}: {exc}",
            stage="approach", sample_index=1, sample_total=total,
            elapsed_ms=0, cause=exc) from exc

    # ---- 100Hz 流式跟踪 ----
    period = 1.0 / float(rate_hz)
    n_ticks = tick_count(duration, speed, rate_hz)
    frames = 0
    late_ticks = 0
    interrupted = False
    kp_vals = [float(kp)] * n
    kd_vals = [float(kd)] * n

    stream_start = clock()
    deadline = stream_start
    for tick in range(n_ticks):
        if _stop_requested(stop_event):
            interrupted = True
            break
        if tick == n_ticks - 1:
            traj_t = last.t
        else:
            traj_t = first.t + min(tick * period * speed, duration)
        q, dq = interpolate(times, plan.samples, traj_t)
        current = sample_index_at(times, traj_t, total)
        elapsed_ms = int(round(
            max(0.0, min(traj_t - first.t, duration)) * 1000.0))
        elapsed_ms = max(0, min(duration_ms, elapsed_ms))
        try:
            arm.joint_follow(q, [v * speed for v in dq], kp_vals, kd_vals)
        except litearm.TransportError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise TrajectoryReplayError(
                f"轨迹回放在第 {current}/{total} 个采样点失败 "
                f"(t={traj_t - first.t:.2f}s): {type(exc).__name__}: {exc}",
                stage="stream", sample_index=current, sample_total=total,
                elapsed_ms=elapsed_ms, cause=exc) from exc
        frames += 1
        if tick == 0 or frames % 10 == 0 or tick == n_ticks - 1:
            _progress("stream", current, elapsed_ms)
        if fault_check_every and frames % fault_check_every == 0:
            st = _latest_state(get_state)
            if st is not None and _state_faulted(st):
                detail = str(_state_field(st, "fault_detail", "") or "")
                raise TrajectoryReplayError(
                    f"轨迹回放在第 {current}/{total} 个采样点检测到机械臂故障"
                    + (f": {detail}" if detail else ""),
                    stage="stream", sample_index=current, sample_total=total,
                    elapsed_ms=elapsed_ms)
        deadline += period
        now = clock()
        delay = deadline - now
        if delay > 0.0:
            sleep(delay)
        else:
            late_ticks += 1
            deadline = now

    elapsed_wall_ms = int(round(max(0.0, clock() - stream_start) * 1000.0))

    # ---- 结尾保持 (正常结束或收到停止都要做, 否则 joint_follow 看门狗 0.1s 后 fail-soft) ----
    state_hold = _latest_state(get_state)
    q_hold = _state_q(state_hold, n)
    hold_target = q_hold if q_hold is not None else list(last.q)
    _progress("hold", total, duration_ms)
    try:
        with _sdk_motion_lock(arm):
            st_cur = _latest_state(get_state)
            q_cur = _state_q(st_cur, n)
            if q_cur is not None and len(hold_target) == n:
                hold_travel = max(abs(a - b)
                                  for a, b in zip(q_cur, hold_target))
            else:
                hold_travel = 0.0
            hold_budget = max(
                TRAJECTORY_HOLD_TIMEOUT_MIN_S,
                hold_travel / (hold_speed * TRAJECTORY_SPEED_LIMIT_RAD_S)
                + TRAJECTORY_HOLD_TIMEOUT_MARGIN_S)
            with _exact_move_timeout(arm, hold_budget):
                _move_call(arm, "movej", "movej_sync", hold_target, hold_speed)
    except litearm.TransportError:
        raise
    except litearm.MotionTimeoutError as exc:
        st = _latest_state(get_state)
        q_after = _state_q(st, n)
        residual = (max(abs(a - b) for a, b in zip(q_after, hold_target))
                    if q_after is not None else float("inf"))
        if (st is not None and _state_enabled_ok(st) and not _state_faulted(st)
                and residual <= hold_tolerance_rad):
            log.info("结尾保持超时但残差 %.3f rad <= %.2f, 视为保持完成",
                     residual, hold_tolerance_rad)
        else:
            raise TrajectoryReplayError(
                f"轨迹回放结尾保持失败 (采样点 {total}/{total}): "
                f"{type(exc).__name__}: {exc}",
                stage="hold", sample_index=total, sample_total=total,
                elapsed_ms=duration_ms, cause=exc) from exc
    except Exception as exc:  # noqa: BLE001
        raise TrajectoryReplayError(
            f"轨迹回放结尾保持失败 (采样点 {total}/{total}): "
            f"{type(exc).__name__}: {exc}",
            stage="hold", sample_index=total, sample_total=total,
            elapsed_ms=duration_ms, cause=exc) from exc

    return {
        "frames": int(frames),
        "lateTicks": int(late_ticks),
        "elapsedMs": int(elapsed_wall_ms),
        "interrupted": bool(interrupted),
        "total": int(total),
    }
