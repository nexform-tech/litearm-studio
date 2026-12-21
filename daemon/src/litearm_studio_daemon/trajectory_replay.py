"""示教轨迹的 daemon 适配层 —— 轨迹引擎在 `litearm-tool-trajectory`。

轨迹模型/校验、时间戳插值、100Hz `joint_follow` 流式、接近与保持、安装重力都由
`litearm_tool_trajectory` (`play` / `record` / `Trajectory`) 提供，本仓不再维护
第二份引擎。这里只保留 studio 自己的策略，用 Arm 代理包住工具调用：

* 线上参数形状与中文错误文案（`TrajectoryReplayError` 的 stage / sample / cause）；
* `trajectory_progress` / `trajectory_record_progress` 广播帧；
* 接近/保持按行程的超时预算与稳态残差容忍（1.12.3 真机 J6 重力下垂会让 SDK
  0.03 rad 的到位门限稳定超时）；
* 回放读取 daemon 的缓存状态，不额外占用串口；
* 流式失败或故障后不发保持（避免掩盖故障或发不安全的目标）；
* 录制由 daemon 侧 SDK 100Hz 状态帧驱动（不再由浏览器 50Hz 采样打时间戳）。

工具模块不 import 硬件 SDK；错误类型按类名识别，`litearm.TransportError` 始终
原样上抛，让 `Session.execute` 记链路丢失。
"""
from __future__ import annotations

import bisect
import logging
import math
import threading
import time
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, Callable, List, Optional, Sequence, Tuple

import litearm
from litearm_tool_trajectory import (
    PlaybackError as ToolPlaybackError,
    RecordingError as ToolRecordingError,
    Sample as ToolSample,
    Trajectory as ToolTrajectory,
    TrajectoryFormatError,
    play as tool_play,
    record as tool_record,
)

from .errors import (
    GripperCalibrationError,
    GripperEstoppedError,
    GripperFaultActiveError,
    GripperLinkError,
    GripperNotConnectedError,
    TrajectoryRecordError,
    TrajectoryReplayError,
)
from .sdk_motion import exact_move_timeout as _exact_move_timeout
from .sdk_motion import sdk_motion_lock as _sdk_motion_lock
from .trajectory_events import normalize_events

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
#: `trajectory_stop` / `trajectory_record_stop` 等收尾的上限 (秒)。
TRAJECTORY_STOP_WAIT_S = 15.0
#: 服务层 (server.py) 在回放时长之外多留的等待余量 (秒)。
TRAJECTORY_TIMEOUT_HEADROOM_S = 60.0
#: `trajectory_record` 的传输层等待上限 (秒): 最多 60000 点 @100Hz = 600s + 余量。
TRAJECTORY_RECORD_TIMEOUT_S = 660.0
#: 固件关节速度上限的最小值 (rad/s), 与 `session.MOVEJ_SPEED_LIMIT_RAD_S` 同口径。
TRAJECTORY_SPEED_LIMIT_RAD_S = 1.75
#: 采样点数量上限 —— 60000 ≈ 100Hz × 10 分钟。
TRAJECTORY_MIN_SAMPLES = 2
TRAJECTORY_MAX_SAMPLES = 60000
#: 回放倍率范围 (1.0 = 记录时节奏)。只允许放慢: >1 会压缩时间轴并放大 dq 前馈,
#: 固件 joint-follow 的速度表跟不上时轨迹会变形 (PR #292 review)。
TRAJECTORY_MIN_SPEED = 0.1
TRAJECTORY_MAX_SPEED = 1.0
#: 每 N 帧查一次缓存的故障位。
TRAJECTORY_FAULT_CHECK_EVERY = 10
#: 接近/保持预算的下限与余量 (秒)。
TRAJECTORY_APPROACH_TIMEOUT_MIN_S = 1.5
TRAJECTORY_APPROACH_TIMEOUT_MARGIN_S = 1.5
TRAJECTORY_HOLD_TIMEOUT_MIN_S = 2.0
TRAJECTORY_HOLD_TIMEOUT_MARGIN_S = 1.5
#: 单个夹爪事件 (抓取/放开) 的等待上限 (秒)。最慢档 5 mm/s 走满 120 mm
#: 行程约 24 s, 再留出加速/建力/收尾余量; 超时会中止回放并报告。
TRAJECTORY_GRIPPER_EVENT_TIMEOUT_S = 60.0
#: 服务层/前端为每个夹爪事件额外预留的超时余量 (秒)。
TRAJECTORY_GRIPPER_EVENT_HEADROOM_S = 10.0
#: 等夹爪 worker 真正取走命令的上限 (秒); 正常只需一个 5ms tick。
TRAJECTORY_GRIPPER_ACK_TIMEOUT_S = 2.0
#: 等待夹爪结果时的状态轮询间隔 (秒); 同时也是保持臂伺服环的节拍。
TRAJECTORY_GRIPPER_POLL_S = 0.01


@dataclass(frozen=True)
class TrajectoryEvent:
    """A gripper action attached to a 0-based trajectory sample index."""

    sample_index: int
    action: str                    # "grasp" | "release"
    force_n: Optional[float] = None


@dataclass(frozen=True)
class TrajectoryPlan:
    """校验后的回放输入: 工具模型 + 回放倍率 + 可选的夹爪事件。"""

    trajectory: ToolTrajectory
    speed: float
    events: Tuple[TrajectoryEvent, ...] = ()

    @property
    def samples(self) -> Tuple[ToolSample, ...]:
        return self.trajectory.samples

    @property
    def total(self) -> int:
        return len(self.trajectory.samples)

    @property
    def duration(self) -> float:
        return self.trajectory.duration

    @property
    def joint_count(self) -> int:
        return self.trajectory.n_joints

    @property
    def times(self) -> Tuple[float, ...]:
        return tuple(s.t for s in self.trajectory.samples)


# ---------------------------------------------------------------------- 状态读取

def _field(state: Any, name: str, default: Any = None) -> Any:
    if state is None:
        return default
    return state.get(name, default) if isinstance(state, dict) else getattr(state, name, default)


def state_q(state: Any) -> Optional[List[float]]:
    """最近状态里的关节角 (有限数值的列表); 读不到/格式不对返回 `None`。"""
    q = _field(state, "q")
    if not isinstance(q, (list, tuple)) or not q:
        return None
    if any(isinstance(v, bool) for v in q):
        return None
    try:
        out = [float(v) for v in q]
    except (TypeError, ValueError):
        return None
    return out if all(math.isfinite(v) for v in out) else None


def _q(state: Any, n: int) -> Optional[List[float]]:
    q = state_q(state)
    return q if q is not None and len(q) == n else None


def _flag(state: Any, name: str, default: bool = False) -> bool:
    val = _field(state, name, None)
    return bool(default) if val is None else bool(val)


def _enabled_ok(state: Any) -> bool:
    """接近/保持超时容忍里的「使能」判据（缺字段的测试桩按使能处理）。"""
    return _flag(state, "enabled", default=True)


def _faulted(state: Any) -> bool:
    return _flag(state, "faulted", default=False)


def _latest_state(get_state: Optional[Callable[[], Any]]) -> Any:
    if get_state is None:
        return None
    try:
        return get_state()
    except Exception:  # noqa: BLE001 - 读不到缓存状态只按"无状态"处理
        return None


def _attr_state(state: Any) -> Any:
    """工具按属性读状态 (`getattr(state, "enabled", ...)`), dict 转成命名空间。"""
    if state is None:
        return SimpleNamespace(enabled=True, faulted=False, fault_detail="")
    return SimpleNamespace(**state) if isinstance(state, dict) else state


def _emit_progress(on_progress: Optional[Callable[[dict], None]],
                   frame: dict) -> None:
    if on_progress is None:
        return
    try:
        on_progress(frame)
    except Exception:  # noqa: BLE001 - 进度回调故障不许中断回放/录制
        log.warning("轨迹进度回调抛出异常 (已忽略)", exc_info=True)


# ---------------------------------------------------------------------- 参数校验

def _finite_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} 需数值")
    v = float(value)
    if not math.isfinite(v):
        raise ValueError(f"{label} 不能包含 NaN/Infinity (需有限数值)")
    return v


def _all_numbers(values: Sequence[Any]) -> bool:
    return all(isinstance(v, (int, float)) and not isinstance(v, bool)
               for v in values)


def validate_trajectory_params(params: Any, *, n_joints: int = 0) -> TrajectoryPlan:
    """校验 `trajectory_replay` 请求参数 → :class:`TrajectoryPlan`。

    只做 studio 线上格式的规则与中文报错；样本形状、有限数、严格递增与关节数
    一致性由 `litearm_tool_trajectory.Trajectory` 复核。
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
    speed = (1.0 if speed_raw is None
             else _finite_number(speed_raw, "trajectory_replay 的 speed"))
    if not (TRAJECTORY_MIN_SPEED <= speed <= TRAJECTORY_MAX_SPEED):
        raise ValueError(
            f"trajectory_replay 的 speed 需在 "
            f"{TRAJECTORY_MIN_SPEED:g}..{TRAJECTORY_MAX_SPEED:g}")

    raw: List[ToolSample] = []
    for i, sample in enumerate(samples):
        if not isinstance(sample, dict) or not {"t", "q", "dq"} <= sample.keys():
            raise ValueError(f"samples[{i}] 需是对象 {{t, q, dq}}")
        t, q, dq = sample["t"], sample["q"], sample["dq"]
        if isinstance(t, bool) or not isinstance(t, (int, float)):
            raise ValueError(f"samples[{i}].t 需数值")
        if (not isinstance(q, (list, tuple)) or not isinstance(dq, (list, tuple))
                or not _all_numbers(q) or not _all_numbers(dq)):
            raise ValueError(f"samples[{i}] 的 q / dq 需是数值数组")
        try:
            raw.append(ToolSample(t=t, q=tuple(q), dq=tuple(dq)))
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(f"samples[{i}] 需是有限数值: {exc}") from exc
    if raw[0].t < 0.0:
        raise ValueError("samples[0].t 需 >= 0")
    try:
        trajectory = ToolTrajectory(
            samples=raw, n_joints=len(raw[0].q) or 1,
            source="studio", rate_hz=TRAJECTORY_STREAM_RATE_HZ)
    except TrajectoryFormatError as exc:
        raise ValueError(f"trajectory_replay 参数无效: {exc}") from exc
    if n_joints > 0 and trajectory.n_joints != n_joints:
        raise ValueError(
            f"轨迹关节数 {trajectory.n_joints} 与机械臂 {n_joints} 不一致")

    events_raw = params.get("events")
    events: List[TrajectoryEvent] = []
    if events_raw is not None:
        try:
            normalized = normalize_events(
                events_raw, len(raw), where="trajectory_replay")
        except ValueError as exc:
            raise ValueError(f"trajectory_replay 的 events 无效: {exc}") from exc
        events = [
            TrajectoryEvent(
                sample_index=int(item["sampleIndex"]),
                action=str(item["action"]),
                force_n=(float(item["forceN"])
                         if item.get("forceN") is not None else None),
            )
            for item in normalized
        ]
    return TrajectoryPlan(trajectory=trajectory, speed=speed,
                          events=tuple(events))


def check_replay_preconditions(state: Any, *, zero_g_active: bool,
                               total: int) -> None:
    """回放前的会话状态检查 —— 不满足就抛 `TrajectoryReplayError` (`precondition`)。"""
    def _fail(message: str) -> None:
        raise TrajectoryReplayError(
            message, stage="precondition", sample_index=1,
            sample_total=int(total), elapsed_ms=0)

    if state is not None:
        enabled_val = _field(state, "enabled", None)
        if enabled_val is not None and not bool(enabled_val):
            _fail("机械臂未使能，无法回放轨迹")
        if _faulted(state):
            _fail("机械臂处于故障状态，无法回放轨迹")
    if zero_g_active:
        zero_g_cls = getattr(litearm, "ZeroGActiveError", None)
        message = "零重力保活进行中，无法回放轨迹 —— 请先退出拖动示教"
        if zero_g_cls is not None:
            raise zero_g_cls(message)
        _fail(message)


# ---------------------------------------------------------------------- 夹爪事件

def _gripper_state(gripper: Any) -> Optional[dict]:
    fn = getattr(gripper, "state", None)
    if not callable(fn):
        return None
    try:
        state = fn()
    except Exception:  # noqa: BLE001 - 读不到状态按"未知"处理
        return None
    return state if isinstance(state, dict) else None


def _gripper_flag(gripper: Any, name: str) -> Optional[bool]:
    fn = getattr(gripper, name, None)
    if isinstance(fn, bool):
        return fn
    if callable(fn):
        try:
            return bool(fn())
        except Exception:  # noqa: BLE001
            return False
    return None


def _gripper_connected(gripper: Any) -> bool:
    if gripper is None:
        return False
    flag = _gripper_flag(gripper, "connected")
    return True if flag is None else flag


def _gripper_estopped(gripper: Any) -> bool:
    flag = _gripper_flag(gripper, "estopped")
    return bool(flag)


def _gripper_enabled(gripper: Any, state: Any) -> bool:
    if isinstance(state, dict) and isinstance(state.get("enabled"), bool):
        return bool(state["enabled"])
    flag = _gripper_flag(gripper, "enabled")
    return bool(flag)


def _gripper_faulted(state: Any) -> bool:
    if not isinstance(state, dict):
        return False
    if state.get("state") == "fault":
        return True
    code = state.get("errorCode")
    return (isinstance(code, int) and not isinstance(code, bool)
            and code not in (0, 1))


def _gripper_grasping(state: Any) -> bool:
    return isinstance(state, dict) and (
        state.get("grasped") is True or state.get("state") == "grasping")


def _gripper_moving(state: Any) -> bool:
    return isinstance(state, dict) and state.get("state") == "moving"


def _gripper_settled_not_grasping(state: Any) -> bool:
    return (isinstance(state, dict)
            and not _gripper_grasping(state)
            and not _gripper_moving(state)
            and state.get("state") in ("holding", "ready"))


def _gripper_connection_problem(
        gripper: Any, state: Any) -> Optional[Tuple[str, BaseException]]:
    if not _gripper_connected(gripper):
        return ("夹爪连接已断开", GripperNotConnectedError("夹爪连接已断开"))
    if _gripper_estopped(gripper) or (
            isinstance(state, dict) and state.get("state") == "stopped"):
        return ("夹爪急停已触发", GripperEstoppedError("夹爪急停已触发"))
    return None


def _gripper_state_problem(
        gripper: Any, state: Any) -> Optional[Tuple[str, Optional[BaseException]]]:
    if not isinstance(state, dict):
        return ("尚未收到夹爪状态帧", None)
    if not _gripper_enabled(gripper, state):
        return ("夹爪已失能", None)
    if _gripper_faulted(state):
        code = state.get("errorCode")
        code_int = (int(code) if isinstance(code, int)
                    and not isinstance(code, bool) else 0)
        text = f"夹爪驱动故障 (0x{code_int:X})" if code_int else "夹爪驱动故障"
        return (text, GripperFaultActiveError(code_int, text))
    return None


def _event_label(plan: TrajectoryPlan, event: TrajectoryEvent,
                 event_index: int) -> str:
    if event.action == "grasp":
        action = (f"夹取 {event.force_n:g} N"
                  if event.force_n is not None else "夹取")
    else:
        action = "放开（张开夹爪）"
    return (f"夹爪事件 {event_index}/{len(plan.events)}: {action}，"
            f"采样点 {event.sample_index + 1}/{plan.total}")


def _event_elapsed_ms(plan: TrajectoryPlan, event: TrajectoryEvent) -> int:
    samples = plan.samples
    if not samples:
        return 0
    t0 = samples[0].t
    t = samples[event.sample_index].t
    return int(round(max(0.0, min(plan.duration, t - t0)) * 1000.0))


def _event_error(plan: TrajectoryPlan, event: TrajectoryEvent, event_index: int,
                 message: str, *, elapsed_ms: Optional[int] = None,
                 cause: Optional[BaseException] = None,
                 gripper_stopped: bool = False,
                 stage: str = "gripper") -> TrajectoryReplayError:
    if elapsed_ms is None:
        elapsed_ms = _event_elapsed_ms(plan, event)
    full_message = f"{message}（{_event_label(plan, event, event_index)}）"
    if gripper_stopped:
        full_message += "；已触发夹爪急停，请先解除急停"
    return TrajectoryReplayError(
        full_message,
        stage=stage, sample_index=event.sample_index + 1,
        sample_total=plan.total, elapsed_ms=int(elapsed_ms),
        event_index=int(event_index), event_total=len(plan.events),
        event_action=event.action,
        event_force_n=(event.force_n if event.action == "grasp" else None),
        gripper_stopped=gripper_stopped, cause=cause)


def _cause_from_alert(alert: dict) -> BaseException:
    kind = alert.get("kind")
    text = str(alert.get("text") or "夹爪动作失败")
    code = alert.get("code")
    code_int = (int(code) if isinstance(code, int)
                and not isinstance(code, bool) else 0)
    if kind == "GripperEstoppedError":
        return GripperEstoppedError(text)
    if kind == "GripperCalibrationError":
        return GripperCalibrationError(text)
    if kind == "GripperFaultActiveError":
        return GripperFaultActiveError(code_int, text)
    if kind == "GripperLinkError":
        return GripperLinkError(text)
    if kind == "GripperNotConnectedError":
        return GripperNotConnectedError(text)
    return ValueError(text)


def _safe_stop_gripper(gripper: Any) -> bool:
    """Best-effort stop for an in-flight gripper action when replay aborts.

    Returns ``True`` when ``gripper.stop`` was issued (it latches the gripper
    e-stop, so callers must report that the operator has to reset it).
    """
    if gripper is None:
        return False
    try:
        state = _gripper_state(gripper)
        if not _gripper_connected(gripper):
            return False
        if _gripper_estopped(gripper) or _gripper_faulted(state):
            return False
        execute = getattr(gripper, "execute", None)
        if callable(execute):
            execute("gripper.stop", {})
            return True
    except Exception:  # noqa: BLE001 - abort path must still report the cause
        log.warning("中止轨迹回放时停止夹爪失败 (已忽略)", exc_info=True)
    return False


def check_gripper_preconditions(gripper: Optional[Any],
                                plan: TrajectoryPlan, *,
                                total: Optional[int] = None) -> None:
    """Refuse an event-carrying trajectory before the arm moves if no gripper.

    Motion-only trajectories (``plan.events`` empty) are untouched: no gripper
    session is required.  With events, the gripper must exist, be connected,
    enabled, not stopped/faulted, and (for grasp) have a measured calibration.
    """
    if not plan.events:
        return
    total = plan.total if total is None else int(total)
    first_event = plan.events[0]

    def fail(message: str, *, event: TrajectoryEvent = first_event,
             event_index: int = 1,
             cause: Optional[BaseException] = None) -> None:
        raise TrajectoryReplayError(
            f"{message}（{_event_label(plan, event, event_index)}）",
            stage="precondition", sample_index=event.sample_index + 1,
            sample_total=total, elapsed_ms=0,
            event_index=event_index, event_total=len(plan.events),
            event_action=event.action,
            event_force_n=(event.force_n if event.action == "grasp" else None),
            cause=cause)

    if gripper is None:
        fail("轨迹包含夹爪抓取/放开事件，但本进程没有夹爪会话"
             "（非 Linux 平台或 --no-gripper），无法回放")
    state = _gripper_state(gripper)
    problem = _gripper_connection_problem(gripper, state)
    if problem is not None:
        fail(problem[0], cause=problem[1])
    problem = _gripper_state_problem(gripper, state)
    if problem is not None:
        fail(problem[0], cause=problem[1])
    gate = state.get("gate") if isinstance(state, dict) else None
    raw_reason = state.get("gateReason") if isinstance(state, dict) else ""
    if not isinstance(gate, str) or not gate:
        reason = str(raw_reason or "未知标定状态")
        fail(f"夹爪标定未就绪（{reason}），无法回放包含夹爪事件的轨迹",
             cause=GripperCalibrationError(reason))
    reason = str(raw_reason or gate)
    if gate not in ("READY", "TEMPLATE"):
        fail(f"夹爪标定未就绪（{reason}），无法回放包含夹爪事件的轨迹",
             cause=GripperCalibrationError(reason))
    if gate == "TEMPLATE":
        for idx, event in enumerate(plan.events, start=1):
            if event.action == "grasp":
                fail(f"夹爪标定未就绪（{reason}），无法执行夹取事件",
                     event=event, event_index=idx,
                     cause=GripperCalibrationError(reason))


# ---------------------------------------------------------------------- 节拍

def sample_index_at(times: Sequence[float], traj_t: float, total: int) -> int:
    """当前轨迹时间对应的 1 基采样序号 (t <= traj_t 的采样点数, 夹在 1..total)。"""
    idx = bisect.bisect_right(times, traj_t)
    return int(max(1, min(total, idx)))


def tick_count(duration_s: float, speed: float,
               rate_hz: float = TRAJECTORY_STREAM_RATE_HZ) -> int:
    """流式节拍总数 (含首末点), 与工具 `play` 同一公式。"""
    return int(math.ceil(duration_s / speed * rate_hz - 1e-9)) + 1


# ---------------------------------------------------------------------- 回放代理

class _ArmProxy:
    """转发未覆盖的属性/方法到真实 Arm；子类只写需要观察或改写的接口。"""

    def __init__(self, arm: Any) -> None:
        self._arm = arm

    def __getattr__(self, name: str) -> Any:
        return getattr(self._arm, name)

    @property
    def n(self) -> int:
        return int(getattr(self._arm, "n", 0) or 0)

    def enable(self, *args: Any, **kwargs: Any) -> Any:
        fn = getattr(self._arm, "enable", None)
        return fn(*args, **kwargs) if fn is not None else None

    def disable(self, *args: Any, **kwargs: Any) -> Any:
        fn = getattr(self._arm, "disable", None)
        return fn(*args, **kwargs) if fn is not None else None


class _PlaybackArm(_ArmProxy):
    """交给 `litearm_tool_trajectory.play()` 的 Arm 代理。

    工具只看到普通 Arm 接口；本代理把 studio 的策略织进去:

    * 状态读取走 daemon 缓存 (`get_state`), 不额外读串口;
    * `movej_sync` 首次调用是接近起点, 流式之后是结尾保持 (保持走 `movej`):
      按行程设置 `arm.move_timeout`, 超时后按缓存状态容忍稳态残差;
    * 流式失败或机械臂故障时拦下结尾保持;
    * `joint_follow` 的节拍用来发 `trajectory_progress` 进度帧并记录失败位置。
    """

    def __init__(self, arm: Any, plan: TrajectoryPlan, *,
                 get_state: Optional[Callable[[], Any]],
                 on_progress: Optional[Callable[[dict], None]],
                 approach_speed: float,
                 hold_speed: float,
                 approach_tolerance_rad: float,
                 hold_tolerance_rad: float,
                 rate_hz: float,
                 gripper: Optional[Any] = None,
                 stop_event: Optional[threading.Event] = None,
                 clock: Callable[[], float],
                 sleep: Callable[[float], None],
                 gripper_event_timeout_s: float,
                 gripper_poll_s: float,
                 on_gripper_stopped: Optional[Callable[[], None]] = None) -> None:
        super().__init__(arm)
        self._get_state = get_state
        self._on_progress = on_progress
        self._approach_speed = float(approach_speed)
        self._hold_speed = float(hold_speed)
        self._approach_tol = float(approach_tolerance_rad)
        self._hold_tol = float(hold_tolerance_rad)
        self._rate_hz = float(rate_hz)
        self._samples = plan.samples
        self._total = len(self._samples)
        self._times = [s.t for s in self._samples]
        self._duration = plan.duration
        self._duration_ms = int(round(self._duration * 1000.0))
        self._speed = float(plan.speed)
        self._n_ticks = tick_count(self._duration, self._speed, self._rate_hz)
        self._plan = plan
        self._events = tuple(plan.events)
        self._next_event = 0
        self._gripper = gripper
        self._stop_event = stop_event
        self._clock = clock
        self._sleep = sleep
        self._gripper_event_timeout_s = float(gripper_event_timeout_s)
        self._gripper_poll_s = float(gripper_poll_s)
        self._on_gripper_stopped = on_gripper_stopped
        self.phase: Optional[str] = None
        self.frames = 0
        self.last_current = 1
        self.last_elapsed = 0
        self.last_traj_t = 0.0
        self.stream_failed = False
        self.stopped_during_event = False
        self.gripper_stopped = False
        self.hold_error: Optional[BaseException] = None

    def get_state(self, refresh: bool = False, timeout: float = 0.5) -> Any:
        return _attr_state(_latest_state(self._get_state))

    def _emit(self, phase: str, current: int, elapsed_ms: int,
              **extra: Any) -> None:
        frame: dict = {
            "t": "trajectory_progress",
            "phase": phase,
            "current": int(max(1, min(self._total, current))),
            "total": int(self._total),
            "elapsedMs": int(max(0, min(self._duration_ms, elapsed_ms))),
            "durationMs": int(self._duration_ms),
        }
        frame.update(extra)
        _emit_progress(self._on_progress, frame)

    def _travel(self, target: Sequence[float], fallback_estimate: bool) -> float:
        q = _q(_latest_state(self._get_state), len(target))
        if q is not None:
            return max(abs(a - b) for a, b in zip(q, target))
        if fallback_estimate:
            # 没有状态帧可量行程: 按"当前姿态可能离首点快半个行程"保守估计。
            return max(abs(float(v)) for v in target) + math.pi
        return 0.0

    def _tolerated(self, target: Sequence[float], tolerance: float) -> bool:
        state = _latest_state(self._get_state)
        q = _q(state, len(target))
        residual = (max(abs(a - b) for a, b in zip(q, target))
                    if q is not None else float("inf"))
        return (state is not None and _enabled_ok(state)
                and not _faulted(state) and residual <= tolerance)

    def _call_move(self, primary: str, fallback: str,
                   target: Sequence[float], speed: float) -> None:
        mover = (getattr(self._arm, primary, None)
                 or getattr(self._arm, fallback, None))
        if mover is None:
            raise AttributeError(f"机械臂不支持 {primary}/{fallback}")
        mover(list(target), speed)

    def movej_sync(self, q: Sequence[float], speed: float = 1.0) -> None:
        target = [float(v) for v in q]
        if self.phase is None:
            self._approach(target, speed)
        else:
            self._hold(target, speed)

    def movej(self, q: Sequence[float], speed: float = 1.0) -> None:
        target = [float(v) for v in q]
        if self.phase is None:
            self._approach(target, speed)
        else:
            self._hold(target, speed)

    def _approach(self, target: List[float], speed: float) -> None:
        self.phase = "approach"
        self._emit("approach", 1, 0)
        travel = self._travel(target, fallback_estimate=True)
        budget = max(
            TRAJECTORY_APPROACH_TIMEOUT_MIN_S,
            travel / (self._approach_speed * TRAJECTORY_SPEED_LIMIT_RAD_S)
            + TRAJECTORY_APPROACH_TIMEOUT_MARGIN_S)
        try:
            with _sdk_motion_lock(self._arm):
                with _exact_move_timeout(self._arm, budget):
                    self._call_move("movej_sync", "movej", target, speed)
        except litearm.TransportError:
            raise
        except litearm.MotionTimeoutError:
            if self._tolerated(target, self._approach_tol):
                log.info("接近起点超时但残差 <= %.2f rad, 继续回放",
                         self._approach_tol)
                return
            raise

    def _hold(self, target: List[float], speed: float) -> None:
        state = _latest_state(self._get_state)
        if self.stream_failed or _faulted(state) or not _enabled_ok(state):
            # 流式失败、机械臂故障或已失能后不许发保持 (可能掩盖故障或发不安全的目标)。
            return
        # 保持目标取最近实测关节角 (读不到才退回工具给的末采样点): 流式结束时
        # 臂可能还落后于最后目标, 直接保持到实测位置比再拽一下更安全。
        measured = _q(state, len(target))
        hold_target = measured if measured is not None else target
        self.phase = "hold"
        self._emit("hold", self._total, self._duration_ms)
        travel = self._travel(hold_target, fallback_estimate=False)
        budget = max(
            TRAJECTORY_HOLD_TIMEOUT_MIN_S,
            travel / (self._hold_speed * TRAJECTORY_SPEED_LIMIT_RAD_S)
            + TRAJECTORY_HOLD_TIMEOUT_MARGIN_S)
        try:
            with _sdk_motion_lock(self._arm):
                with _exact_move_timeout(self._arm, budget):
                    self._call_move("movej", "movej_sync", hold_target, speed)
        except litearm.MotionTimeoutError as exc:
            if self._tolerated(hold_target, self._hold_tol):
                log.info("结尾保持超时但残差 <= %.2f rad, 视为保持完成",
                         self._hold_tol)
                return
            self.hold_error = exc
            raise
        except Exception as exc:  # noqa: BLE001 - 工具会吞掉保持异常, 这里记下
            self.hold_error = exc
            raise

    def joint_follow(self, q: Sequence[float], dq: Sequence[float],
                     kp: Sequence[float], kd: Sequence[float]) -> None:
        self.phase = "stream"
        tick = self.frames
        first = self._samples[0]
        last = self._samples[-1]
        if tick >= self._n_ticks - 1:
            traj_t = last.t
        else:
            traj_t = first.t + min(
                tick * (1.0 / self._rate_hz) * self._speed, self._duration)
        current = sample_index_at(self._times, traj_t, self._total)
        elapsed_ms = int(round(
            max(0.0, min(traj_t - first.t, self._duration)) * 1000.0))
        elapsed_ms = max(0, min(self._duration_ms, elapsed_ms))
        self.last_current = current
        self.last_elapsed = elapsed_ms
        self.last_traj_t = traj_t - first.t
        try:
            self._arm.joint_follow(list(q), list(dq), list(kp), list(kd))
        except Exception:
            self.stream_failed = True
            raise
        self.frames += 1
        if tick == 0 or (tick + 1) % 10 == 0 or tick == self._n_ticks - 1:
            self._emit("stream", current, elapsed_ms)
        if self._events and not self.stopped_during_event:
            self._check_gripper_health_before_event(current, elapsed_ms)
            self._run_due_events(current, q, dq, kp, kd, elapsed_ms)

    # ------------------------------------------------------------------ 夹爪事件
    def _check_gripper_health_before_event(self, current: int,
                                           elapsed_ms: int) -> None:
        """Abort promptly if the gripper stops/faults/disconnects mid-stream."""
        if self._next_event >= len(self._events):
            return
        if self._stop_event is not None and self._stop_event.is_set():
            return
        event = self._events[self._next_event]
        event_index = self._next_event + 1
        state = _gripper_state(self._gripper)
        problem = _gripper_connection_problem(self._gripper, state)
        if problem is None:
            problem = _gripper_state_problem(self._gripper, state)
        if problem is None:
            return
        message, cause = problem
        raise _event_error(
            self._plan, event, event_index,
            f"夹爪不可用，轨迹回放中止: {message}",
            elapsed_ms=elapsed_ms, cause=cause)

    def _run_due_events(self, current: int, q: Sequence[float],
                        dq: Sequence[float], kp: Sequence[float],
                        kd: Sequence[float], elapsed_ms: int) -> None:
        while self._next_event < len(self._events):
            event = self._events[self._next_event]
            if current < event.sample_index + 1:
                return
            event_index = self._next_event + 1
            if self._stop_event is not None and self._stop_event.is_set():
                self.stopped_during_event = True
                self._next_event = len(self._events)
                return
            stopped = self._run_gripper_event(
                event, event_index, q, dq, kp, kd, elapsed_ms)
            if stopped:
                self.stopped_during_event = True
                self._next_event = len(self._events)
                return
            self._next_event += 1

    def _run_gripper_event(self, event: TrajectoryEvent, event_index: int,
                           q: Sequence[float], dq: Sequence[float],
                           kp: Sequence[float], kd: Sequence[float],
                           stream_elapsed_ms: int) -> bool:
        """Execute one grasp/release and wait for the gripper's real outcome.

        Returns ``True`` when a replay stop interrupted the wait (the caller
        marks the replay interrupted); raises ``TrajectoryReplayError`` with
        ``stage="gripper"`` on fault/stop/disconnect/timeout/failed grasp.
        """
        del dq
        gripper = self._gripper
        plan = self._plan
        event_ms = _event_elapsed_ms(plan, event)
        self.last_current = event.sample_index + 1
        self.last_elapsed = event_ms
        extra: dict = {
            "eventIndex": int(event_index),
            "eventTotal": int(len(self._events)),
            "eventAction": event.action,
        }
        if event.action == "grasp" and event.force_n is not None:
            extra["eventForceN"] = float(event.force_n)
        self._emit("gripper", event.sample_index + 1, event_ms, **extra)
        del stream_elapsed_ms

        if self._stop_event is not None and self._stop_event.is_set():
            return True
        state = _gripper_state(gripper)
        problem = _gripper_connection_problem(gripper, state)
        if problem is None:
            problem = _gripper_state_problem(gripper, state)
        if problem is not None:
            message, cause = problem
            raise _event_error(plan, event, event_index,
                               f"夹爪不可用: {message}", cause=cause)

        before = state if isinstance(state, dict) else {}
        before_grasping = _gripper_grasping(before)
        before_signature = (before.get("state"), before.get("grasped"))
        method = "gripper.grasp" if event.action == "grasp" else "gripper.open"
        params = ({"forceN": float(event.force_n)}
                  if event.action == "grasp" else {})

        applied_fn = getattr(gripper, "applied_commands", None)
        frame_fn = getattr(gripper, "frame_seq", None)
        ack_needed = callable(applied_fn)
        frame_needed = callable(frame_fn)
        ack_before = self._counter(applied_fn) if ack_needed else 0
        frame_before = self._counter(frame_fn) if frame_needed else 0

        alerts: List[dict] = []
        alerts_lock = threading.Lock()

        def _on_frame(frame: Any) -> None:
            if not isinstance(frame, dict) or frame.get("t") != "gripper_alert":
                return
            level = str(frame.get("level", "")).lower()
            if level in ("warn", "warning", "error", "fatal"):
                with alerts_lock:
                    alerts.append(dict(frame))

        listener = None
        add_listener = getattr(gripper, "add_listener", None)
        remove_listener = getattr(gripper, "remove_listener", None)
        if callable(add_listener):
            try:
                add_listener(_on_frame)
                listener = _on_frame
            except Exception:  # noqa: BLE001 - alerts are best-effort
                listener = None

        try:
            execute = getattr(gripper, "execute", None)
            if not callable(execute):
                raise _event_error(
                    plan, event, event_index, "夹爪会话不支持执行命令")
            try:
                execute(method, params)
            except Exception as exc:  # noqa: BLE001 - reported with event info
                raise _event_error(
                    plan, event, event_index,
                    f"夹爪命令被拒绝: {type(exc).__name__}: {exc}",
                    cause=exc) from exc
            return self._wait_gripper_event(
                event, event_index, method, params,
                before, before_grasping, before_signature,
                ack_needed, frame_needed, ack_before, frame_before,
                alerts, alerts_lock,
                q, kp, kd, event_ms)
        finally:
            if listener is not None and callable(remove_listener):
                try:
                    remove_listener(listener)
                except Exception:  # noqa: BLE001
                    pass

    def _stop_gripper(self) -> bool:
        stopped = _safe_stop_gripper(self._gripper)
        if stopped:
            self.gripper_stopped = True
            if self._on_gripper_stopped is not None:
                try:
                    self._on_gripper_stopped()
                except Exception:  # noqa: BLE001
                    log.warning("夹爪急停通知回调失败 (已忽略)", exc_info=True)
        return stopped

    def _counter(self, fn: Any) -> int:
        try:
            value = fn()
        except Exception:  # noqa: BLE001
            return 0
        return int(value) if isinstance(value, int) and not isinstance(value, bool) else 0

    def _wait_gripper_event(
        self, event: TrajectoryEvent, event_index: int,
        method: str, params: dict,
        before: dict, before_grasping: bool, before_signature: tuple,
        ack_needed: bool, frame_needed: bool,
        ack_before: int, frame_before: int,
        alerts: List[dict], alerts_lock: threading.Lock,
        q: Sequence[float], kp: Sequence[float], kd: Sequence[float],
        event_ms: int) -> bool:
        del method, params
        plan = self._plan
        gripper = self._gripper
        applied_fn = getattr(gripper, "applied_commands", None) if ack_needed else None
        frame_fn = getattr(gripper, "frame_seq", None) if frame_needed else None
        grasp = event.action == "grasp"
        action_text = ("夹取" if grasp else "张开")
        q_hold = [float(v) for v in q]
        zero_dq = [0.0] * len(q_hold)
        kp_list = [float(v) for v in kp]
        kd_list = [float(v) for v in kd]
        started = self._clock()
        deadline = started + self._gripper_event_timeout_s
        ack_deadline = min(deadline, started + TRAJECTORY_GRIPPER_ACK_TIMEOUT_S)
        ack_done = not ack_needed
        frame_baseline = frame_before if frame_needed else None
        saw_moving = False
        had_counter = ack_needed or frame_needed

        while True:
            if self._stop_event is not None and self._stop_event.is_set():
                self._stop_gripper()
                return True
            with alerts_lock:
                alert = alerts[0] if alerts else None
            if alert is not None:
                text = str(alert.get("text") or "夹爪动作失败")
                stopped = self._stop_gripper()
                raise _event_error(
                    plan, event, event_index,
                    f"夹爪{action_text}被拒绝或失败: {text}",
                    elapsed_ms=event_ms, cause=_cause_from_alert(alert),
                    gripper_stopped=stopped)

            arm_state = _latest_state(self._get_state)
            if arm_state is not None:
                if _faulted(arm_state):
                    stopped = self._stop_gripper()
                    detail = str(_field(arm_state, "fault_detail", "") or "")
                    message = "夹爪事件执行期间机械臂故障"
                    if detail:
                        message += f": {detail}"
                    raise _event_error(plan, event, event_index, message,
                                       elapsed_ms=event_ms,
                                       gripper_stopped=stopped)
                if not _enabled_ok(arm_state):
                    stopped = self._stop_gripper()
                    raise _event_error(
                        plan, event, event_index,
                        "夹爪事件执行期间机械臂已失能", elapsed_ms=event_ms,
                        gripper_stopped=stopped)

            state = _gripper_state(gripper)
            problem = _gripper_connection_problem(gripper, state)
            if problem is not None:
                message, cause = problem
                raise _event_error(plan, event, event_index, message,
                                   elapsed_ms=event_ms, cause=cause)
            if isinstance(state, dict):
                state_problem = _gripper_state_problem(gripper, state)
                if state_problem is not None:
                    message, cause = state_problem
                    raise _event_error(plan, event, event_index, message,
                                       elapsed_ms=event_ms, cause=cause)
                if _gripper_moving(state):
                    saw_moving = True

            now_counter = self._counter(applied_fn) if ack_needed else 0
            now_frame = self._counter(frame_fn) if frame_needed else 0
            if ack_needed and not ack_done and now_counter > ack_before:
                ack_done = True
                # Require a telemetry frame published after the command was
                # applied so state() cannot show the pre-command snapshot.
                frame_baseline = now_frame
            frame_done = ((not frame_needed)
                          or (frame_baseline is not None
                              and now_frame > frame_baseline))
            confirmed = ack_done and frame_done

            if isinstance(state, dict) and confirmed:
                state_signature = (state.get("state"), state.get("grasped"))
                state_changed = state_signature != before_signature
                if grasp:
                    if _gripper_grasping(state):
                        return False
                    if _gripper_settled_not_grasping(state):
                        # A 0 N grasp is a plain position close: it settles in
                        # HOLD with grasped=False and is a completed close.
                        if event.force_n is not None and event.force_n <= 0.0:
                            return False
                        # With an explicit command ack + fresh frame this is a
                        # real failed grasp (stalled/refused); without counters
                        # require evidence the command actually moved the FSM.
                        if had_counter or saw_moving or state_changed or before_grasping:
                            raise _event_error(
                                plan, event, event_index,
                                "夹爪夹取失败：未进入力控夹持状态",
                                elapsed_ms=event_ms)
                else:
                    if _gripper_settled_not_grasping(state):
                        return False

            now = self._clock()
            if ack_needed and not ack_done and now >= ack_deadline:
                stopped = self._stop_gripper()
                raise _event_error(
                    plan, event, event_index,
                    f"等待夹爪取走{action_text}命令超时", elapsed_ms=event_ms,
                    gripper_stopped=stopped)
            if now >= deadline:
                stopped = self._stop_gripper()
                raise _event_error(
                    plan, event, event_index,
                    f"等待夹爪{action_text}完成超时 "
                    f"({self._gripper_event_timeout_s:g}s)",
                    elapsed_ms=event_ms, gripper_stopped=stopped)

            # Keep the arm's joint-follow servo loop alive while the gripper
            # acts; otherwise the firmware fails soft after 0.1 s without a
            # command and the arm stops holding the event pose.
            try:
                self._arm.joint_follow(q_hold, zero_dq, kp_list, kd_list)
            except litearm.TransportError:
                raise
            except Exception as exc:  # noqa: BLE001
                stopped = self._stop_gripper()
                raise _event_error(
                    plan, event, event_index,
                    f"夹爪事件期间机械臂保持失败: {type(exc).__name__}: {exc}",
                    elapsed_ms=event_ms, cause=exc,
                    gripper_stopped=stopped) from exc

            remaining = deadline - now
            step = self._gripper_poll_s
            if remaining > 0.0:
                step = min(step, remaining)
            self._sleep(max(0.0, step))


def _map_tool_playback_error(exc: ToolPlaybackError,
                             proxy: _PlaybackArm) -> TrajectoryReplayError:
    total = proxy._total
    if proxy.frames > 0 or proxy.phase == "stream":
        current = proxy.last_current
        elapsed = proxy.last_elapsed
        detail = str(_field(_latest_state(proxy._get_state), "fault_detail", "") or "")
        message = f"轨迹回放在第 {current}/{total} 个采样点检测到机械臂故障"
        if detail:
            message += f": {detail}"
        elif str(exc):
            message += f": {exc}"
        return TrajectoryReplayError(
            message, stage="stream", sample_index=current,
            sample_total=total, elapsed_ms=elapsed)
    if proxy.phase == "approach":
        return TrajectoryReplayError(
            f"轨迹回放接近起点失败 (采样点 1/{total}): {exc}",
            stage="approach", sample_index=1, sample_total=total, elapsed_ms=0)
    return TrajectoryReplayError(
        f"轨迹回放前置条件不满足: {exc}", stage="precondition",
        sample_index=1, sample_total=total, elapsed_ms=0)


def _map_stream_error(exc: Exception, proxy: _PlaybackArm,
                      total: int) -> TrajectoryReplayError:
    if proxy.phase == "approach":
        return TrajectoryReplayError(
            f"轨迹回放接近起点失败 (采样点 1/{total}): "
            f"{type(exc).__name__}: {exc}",
            stage="approach", sample_index=1, sample_total=total,
            elapsed_ms=0, cause=exc)
    if proxy.phase in ("stream", "hold") or proxy.frames > 0:
        current = proxy.last_current
        elapsed = proxy.last_elapsed
        return TrajectoryReplayError(
            f"轨迹回放在第 {current}/{total} 个采样点失败 "
            f"(t={proxy.last_traj_t:.2f}s): {type(exc).__name__}: {exc}",
            stage="stream", sample_index=current, sample_total=total,
            elapsed_ms=elapsed, cause=exc)
    return TrajectoryReplayError(
        f"轨迹回放前置条件不满足: {type(exc).__name__}: {exc}",
        stage="precondition", sample_index=1, sample_total=total,
        elapsed_ms=0, cause=exc)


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
    gripper: Optional[Any] = None,
    gripper_event_timeout_s: float = TRAJECTORY_GRIPPER_EVENT_TIMEOUT_S,
    gripper_poll_s: float = TRAJECTORY_GRIPPER_POLL_S,
    on_gripper_stopped: Optional[Callable[[], None]] = None,
) -> dict:
    """按 `plan` 流式驱动机械臂; 返回线上 `res.v` 形状的结果字典。

    引擎是 `litearm_tool_trajectory.play()`; 接近/流式/保持的策略与进度由
    :class:`_PlaybackArm` 代理提供。`litearm.TransportError` 始终原样上抛。

    `plan.events` 非空时, 每个事件会在到达对应采样点后通过 `gripper` 执行并
    等待真实结果 (夹爪命令是排队返回的), 期间持续发送 `joint_follow` 保持臂
    的伺服环; 没有夹爪会话会在任何运动之前以 `precondition` 拒绝。
    """
    clock = time.monotonic if clock is None else clock
    sleep = time.sleep if sleep is None else sleep
    total = plan.total
    duration_ms = int(round(plan.duration * 1000.0))
    if plan.events and not (stop_event is not None and stop_event.is_set()):
        check_gripper_preconditions(gripper, plan, total=total)
    proxy = _PlaybackArm(
        arm, plan,
        get_state=get_state, on_progress=on_progress,
        approach_speed=approach_speed, hold_speed=hold_speed,
        approach_tolerance_rad=approach_tolerance_rad,
        hold_tolerance_rad=hold_tolerance_rad, rate_hz=rate_hz,
        gripper=gripper, stop_event=stop_event, clock=clock, sleep=sleep,
        gripper_event_timeout_s=gripper_event_timeout_s,
        gripper_poll_s=gripper_poll_s,
        on_gripper_stopped=on_gripper_stopped)

    try:
        stats = tool_play(
            proxy, plan.trajectory,
            rate_hz=rate_hz, speed=plan.speed, kp=kp, kd=kd,
            approach=True, approach_speed=approach_speed,
            loops=1, hold=True, hold_speed=hold_speed,
            stop_event=stop_event, clock=clock, sleep=sleep,
            disable_after=False, fault_check_every=fault_check_every,
            gravity=None,
        )
    except litearm.TransportError:
        raise
    except TrajectoryReplayError:
        raise
    except ToolPlaybackError as exc:
        raise _map_tool_playback_error(exc, proxy) from exc
    except Exception as exc:  # noqa: BLE001 - 按代理记录的阶段归类
        if isinstance(exc, litearm.TransportError):
            raise
        raise _map_stream_error(exc, proxy, total) from exc

    # 工具在 finally 里对保持失败只记日志 (best-effort), 这里把代理记下的
    # 保持错误重新抛出来, 与回放其他阶段一致。
    if proxy.hold_error is not None:
        exc = proxy.hold_error
        if isinstance(exc, litearm.TransportError):
            raise exc
        raise TrajectoryReplayError(
            f"轨迹回放结尾保持失败 (采样点 {total}/{total}): "
            f"{type(exc).__name__}: {exc}",
            stage="hold", sample_index=total, sample_total=total,
            elapsed_ms=duration_ms, cause=exc) from exc

    result = {
        "frames": int(stats.frames),
        "lateTicks": int(stats.late_ticks),
        "elapsedMs": int(round(stats.elapsed_s * 1000.0)),
        "interrupted": bool(stats.interrupted or proxy.stopped_during_event),
        "total": int(total),
    }
    if proxy.gripper_stopped:
        result["gripperStopped"] = True
    return result


# ---------------------------------------------------------------------- 录制代理

class _RecordArm(_ArmProxy):
    """交给 `litearm_tool_trajectory.record()` 的 Arm 代理。

    录制由工具在 daemon 侧按 100Hz 轮询 SDK 被动状态帧 (带 SDK 帧时间戳),
    代理只观察新鲜帧来广播进度并在达到采样上限时置停止事件。
    """

    def __init__(self, arm: Any, *,
                 stop_event: Optional[threading.Event],
                 on_progress: Optional[Callable[[dict], None]],
                 max_samples: Optional[int]) -> None:
        super().__init__(arm)
        self._stop_event = stop_event
        self._on_progress = on_progress
        self._max_samples = max_samples
        self._probed = False
        self._first_stamp: Optional[float] = None
        self._last_stamp: Optional[float] = None
        self.count = 0

    def get_state(self, refresh: bool = False, timeout: float = 0.5) -> Any:
        msg = self._arm.get_state(refresh=refresh, timeout=timeout)
        if not refresh:
            return msg
        if not self._probed:
            # 工具进入循环前会先读一帧做使能/重力检查, 不算采样点。
            self._probed = True
            return msg
        stamp = getattr(msg, "timestamp", 0.0) or 0.0
        if self._last_stamp is not None and stamp <= self._last_stamp:
            # 被动流停顿时 SDK 会回旧缓存帧; 工具也会跳过它, 这里不计数。
            return msg
        if self._first_stamp is None:
            self._first_stamp = stamp
        self._last_stamp = stamp
        self.count += 1
        elapsed_ms = int(round(max(0.0, stamp - self._first_stamp) * 1000.0))
        _emit_progress(self._on_progress, {
            "t": "trajectory_record_progress",
            "count": int(self.count),
            "elapsedMs": int(elapsed_ms),
        })
        if (self._max_samples is not None
                and self.count >= self._max_samples
                and self._stop_event is not None):
            self._stop_event.set()
        return msg


def record_trajectory(
    arm: Any,
    *,
    stop_event: Optional[threading.Event] = None,
    on_progress: Optional[Callable[[dict], None]] = None,
    max_samples: Optional[int] = TRAJECTORY_MAX_SAMPLES,
    rate_hz: float = TRAJECTORY_STREAM_RATE_HZ,
    clock: Optional[Callable[[], float]] = None,
    sleep: Optional[Callable[[float], None]] = None,
) -> dict:
    """用 `litearm_tool_trajectory.record()` 在 daemon 侧录制轨迹。

    调用方 (Session) 负责零重力会话与前置条件; 这里 `zero_g=False` 不代管
    零重力进出。返回线上结果: `{samples: [{t, q, dq}], count, durationMs}`。
    """
    clock = time.monotonic if clock is None else clock
    sleep = time.sleep if sleep is None else sleep
    if stop_event is None:
        stop_event = threading.Event()
    proxy = _RecordArm(
        arm, stop_event=stop_event, on_progress=on_progress,
        max_samples=max_samples)
    try:
        trajectory = tool_record(
            proxy, rate_hz=rate_hz, zero_g=False, stop_event=stop_event,
            clock=clock, sleep=sleep)
    except ToolRecordingError as exc:
        cause = exc.__cause__
        if isinstance(cause, litearm.TransportError):
            raise cause
        if (stop_event is not None and stop_event.is_set()
                and proxy.count == 0):
            return {"samples": [], "count": 0, "durationMs": 0}
        raise TrajectoryRecordError(f"轨迹录制失败: {exc}") from exc
    except litearm.TransportError:
        raise

    samples = [
        {"t": float(s.t), "q": [float(v) for v in s.q],
         "dq": [float(v) for v in s.dq]}
        for s in trajectory.samples
    ]
    return {
        "samples": samples,
        "count": len(samples),
        "durationMs": int(round(trajectory.duration * 1000.0)),
    }
