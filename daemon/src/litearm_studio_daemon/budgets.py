"""Single owner of motion timing/speed limits and command wait budgets.

`session`, `server` and `trajectory_replay` all read these numbers from here;
the JSON client keeps only a generous fallback because the daemon enforces the
real budget.
"""
from __future__ import annotations

import math
from typing import Any, Optional

#: 通用命令的传输层等待上限 (秒) —— 防止 SDK 调用在命令执行器上永久卡住。
COMMAND_TIMEOUT_S = 60.0
#: `joint_jog_start` 是按住才返回的长 RPC: 最慢 1% 速度跨最高轴量程 (~5.6 rad)
#: 约 320s, 留出余量取 600s; 到达软限位会自动结束, 所以等待有上界。
JOINT_JOG_COMMAND_TIMEOUT_S = 600.0
#: `move_path` 的等待上限 (秒) —— 必须大于 SDK 侧预算, 留出规划/收尾余量。
MOVE_PATH_COMMAND_TIMEOUT_S = 180.0
#: 传输层比 daemon 给 SDK 的等待预算多留的余量 (秒)。
COMMAND_TIMEOUT_HEADROOM_S = 15.0

#: 固件关节速度上限的最小值 (rad/s; 1.12.3: J1/J2/J5–J7=2.0, J3/J4=1.75)。
#: `movej`/`movej_sync` 的耗时上界按它估只会偏大、不会偏小。
MOVEJ_SPEED_LIMIT_RAD_S = 1.75
#: 关节运动等待预算的启停/调度余量 (秒)。
MOVEJ_TIMEOUT_MARGIN_S = 5.0

#: 固件 `home` 的关节速度是写死的 0.10 rad/s (SDK `Arm.home` 的文档)。
HOME_SPEED_RAD_S = 0.10
#: 回零等待的下限 (与旧行为一致) 与上限 (约 5.5 rad 行程 + 余量)。
HOME_TIMEOUT_MIN_S = 15.0
HOME_TIMEOUT_MAX_S = 60.0
#: 到位判据要连续静止若干帧, 另给启停/调度留余量。
HOME_TIMEOUT_MARGIN_S = 5.0

#: `move_path` 期间给 SDK 的等待预算下限 (秒); 调用期间临时抬到至少这个值。
MOVE_PATH_TIMEOUT_MIN_S = 120.0

#: 回放 socket 预算在记录时长之外多留的余量 (秒)。
TRAJECTORY_TIMEOUT_HEADROOM_S = 60.0
#: `trajectory_record` 的传输层等待上限 (秒): 最多 60000 点 @100Hz = 600s + 余量。
TRAJECTORY_RECORD_TIMEOUT_S = 660.0
#: 固件关节速度上限的最小值 (rad/s), 与 `MOVEJ_SPEED_LIMIT_RAD_S` 同口径。
TRAJECTORY_SPEED_LIMIT_RAD_S = MOVEJ_SPEED_LIMIT_RAD_S
#: 回放倍率范围 (1.0 = 记录时节奏); 只允许放慢。
TRAJECTORY_MIN_SPEED = 0.1
TRAJECTORY_MAX_SPEED = 1.0


def joint_move_timeout_s(current: Any, target: Any, current_q: Any,
                         speed: Any) -> float:
    """`movej` / `movej_sync` 的 SDK 等待预算 —— 按最大关节行程与倍率算。

    `current` 是 `arm.move_timeout` 的当前值 (缺省/非法时按 0 处理); 只升不降。
    `current_q` 与 `target` 轴数不一致 (或还没收到状态帧) 时按保守行程估计。
    """
    try:
        base = float(current)
    except (TypeError, ValueError):
        base = 0.0
    if not math.isfinite(base):
        base = 0.0
    try:
        v = float(speed)
    except (TypeError, ValueError):
        v = 0.0
    if not math.isfinite(v) or v <= 0.0:
        return base
    try:
        tgt = [float(x) for x in target]
    except (TypeError, ValueError):
        return base
    if not tgt:
        return base
    try:
        cur = [float(x) for x in current_q] if current_q is not None else []
    except (TypeError, ValueError):
        cur = []
    if len(cur) == len(tgt):
        travel = max(abs(a - b) for a, b in zip(tgt, cur))
    else:
        travel = max(abs(a) for a in tgt) + math.pi
    needed = travel / (v * MOVEJ_SPEED_LIMIT_RAD_S) + MOVEJ_TIMEOUT_MARGIN_S
    return max(base, needed)


def move_path_timeout_s(current: Any) -> float:
    """`move_path` 期间给 SDK 的等待预算 —— 至少 `MOVE_PATH_TIMEOUT_MIN_S`。

    `current` 是 `arm.move_timeout` 的当前值 (缺省/非法时按 0 处理); 只升不降。
    """
    try:
        base = float(current)
    except (TypeError, ValueError):
        base = 0.0
    return max(base, MOVE_PATH_TIMEOUT_MIN_S)


def home_timeout_s(state: Any) -> float:
    """按 `max|q| / 0.10 rad/s + 余量` 算回零要等多久, 夹在 [15, 60] 秒。"""
    q = getattr(state, "q", None) if state is not None else None
    if not q:
        return HOME_TIMEOUT_MIN_S
    travel = max(abs(float(v)) for v in q)
    return min(HOME_TIMEOUT_MAX_S,
               max(HOME_TIMEOUT_MIN_S,
                   travel / HOME_SPEED_RAD_S + HOME_TIMEOUT_MARGIN_S))


def command_timeout_s(method: str, params: Optional[dict] = None,
                      state: Optional[dict] = None) -> float:
    """单条命令在传输层的兜底等待上限。

    * `move_path` 固定用 `MOVE_PATH_COMMAND_TIMEOUT_S`；
    * `joint_jog_start` 固定用 `JOINT_JOG_COMMAND_TIMEOUT_S`；
    * `movej`/`movej_sync` 按目标行程与倍率估算，与 `joint_move_timeout_s` 同口径，再留余量；
    * `trajectory_replay` 按记录时长 / 回放倍率加余量估算；
    * `trajectory_record` 用固定上限；
    * 其余命令套 `COMMAND_TIMEOUT_S` 兜底。
    """
    if method == "move_path":
        return MOVE_PATH_COMMAND_TIMEOUT_S
    if method == "trajectory_record":
        return TRAJECTORY_RECORD_TIMEOUT_S
    if method == "joint_jog_start":
        return JOINT_JOG_COMMAND_TIMEOUT_S
    if method in ("movej", "movej_sync") and isinstance(params, dict):
        q = params.get("q")
        if isinstance(q, (list, tuple)) and q:
            speed = params.get("speed")
            current_q = state.get("q") if isinstance(state, dict) else None
            budget = joint_move_timeout_s(
                0.0, q, current_q, 1.0 if speed is None else speed)
            return max(COMMAND_TIMEOUT_S, budget + COMMAND_TIMEOUT_HEADROOM_S)
    if method == "trajectory_replay" and isinstance(params, dict):
        samples = params.get("samples")
        speed = params.get("speed")
        if speed is None:
            speed = 1.0
        duration_s: Optional[float] = None
        if (isinstance(samples, (list, tuple)) and len(samples) >= 2
                and isinstance(samples[0], dict)
                and isinstance(samples[-1], dict)):
            t0 = samples[0].get("t")
            t1 = samples[-1].get("t")
            if (isinstance(t0, (int, float)) and not isinstance(t0, bool)
                    and isinstance(t1, (int, float)) and not isinstance(t1, bool)
                    and math.isfinite(t0) and math.isfinite(t1)
                    and t1 >= t0):
                duration_s = float(t1) - float(t0)
        if (duration_s is not None
                and isinstance(speed, (int, float))
                and not isinstance(speed, bool)
                and math.isfinite(speed)
                and TRAJECTORY_MIN_SPEED <= float(speed) <= TRAJECTORY_MAX_SPEED):
            return max(COMMAND_TIMEOUT_S,
                       duration_s / float(speed)
                       + TRAJECTORY_TIMEOUT_HEADROOM_S)
    return COMMAND_TIMEOUT_S
