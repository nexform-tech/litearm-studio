"""会话与命令执行 —— 计划 2 节那四条设计原则的落点。

职责边界 (与 `server.py` 的分工):

* 本模块**只**管会话: `Arm` 的持有、连接/断开、状态轮询、命令白名单与串行执行、
  运动互斥。它不认得 HTTP/WebSocket/JSON —— 唯一的对外通道是
  `arm_info()` / `state()` / `execute()` 三个方法与一个**监听器**回调
  (把 `conn` / `state` / 错误事件推给上层)。
* `server.py` 只做传输: 把监听器事件变成 WS 帧, 把 WS 上行变成 `execute()` 调用。

四条原则各自的落点:

1. **唯一上游** —— 只有本模块 import `litearm`; 前端永不碰串口。
2. **状态与命令分离** —— `_poll_loop` 以 50Hz 读 `arm.get_state().value` (SDK 的
   **缓存帧**, 不发串口帧), 与 `_executor` 上跑的慢命令 (movej 可能十几秒) 互不阻塞。
   ⚠ **缓存帧不等于链路还活着**: 设备一断, SDK 的缓存永远回最后一帧好数据。所以
   `_status` 不能只看"上次握手成功" —— 断线判据是**被动状态流的到达时刻**
   (`_poll_once` + `LINK_STALE_AFTER_S`), 后果是落 `error` 态并**自愈**
   (`_note_link_lost` / `_recover_link`)。
3. **命令串行** —— 普通 SDK 调用都在 `ThreadPoolExecutor(max_workers=1)` 上跑;
   运动互斥 (`motion_in_flight`) 在**提交之前**判定, 在途时新运动命令**立刻被拒**
   (不排队)。⚠ **降能量方向的安全命令例外** (`estop`/`disable`): 它们走另一条
   单线程执行器, 与在途运动**并行** —— 否则"永远可达"会被一条阻塞到 `move_timeout`
   的 `movej` 吃掉 (见 `ENERGY_DOWN_COMMANDS`)。
4. **安全在本地程序里** —— 客户端断开**不**杀会话; `estop`/`disable` 这种降能量动作
   只需会话存在, 不依赖浏览器是否活着。
"""
from __future__ import annotations

import base64
import binascii
import logging
import math
import secrets
import struct
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import litearm
from litearm import Arm
from litearm.model import MODEL_JM_N as GRAVITY_JOINT_COUNT

from . import statemap
from . import activation
from . import dfu
from . import joint_jog
from . import obs
from . import ownership
from . import ports
from . import trajectory_replay
from . import zeroing
from .sdk_motion import call_with_move_timeout as _call_with_move_timeout
from .sdk_motion import sdk_motion_lock as _sdk_motion_lock
from .errors import (NOT_CONNECTED_DFU_PRESENT, NOT_CONNECTED_NO_SESSION,
                     FirmwareUpgradeError, JointJogError, MotionBusyError,
                     NotConnectedCommandError, PortChangeWhileConnectedError,
                     TrajectoryRecordError, TrajectoryReplayError, TuningError,
                     UpdateInProgressError, UpgradeBusyError,
                     UnknownCommandError, ZeroingError)
from .tuning import catalog as tuning_catalog
from .tuning import hyy as tuning_hyy
from .tuning import io as tuning_io
from .tuning import model as tuning_model
from .trajectory_replay import (TRAJECTORY_APPROACH_SPEED,
                                TRAJECTORY_APPROACH_TOLERANCE_RAD,
                                TRAJECTORY_HOLD_SPEED,
                                TRAJECTORY_HOLD_TOLERANCE_RAD, TRAJECTORY_KD,
                                TRAJECTORY_KP, TRAJECTORY_STOP_WAIT_S,
                                TRAJECTORY_STREAM_RATE_HZ,
                                TRAJECTORY_TIMEOUT_HEADROOM_S)

log = logging.getLogger("litearm_studio_daemon.session")

#: `_note_command(trace=...)` 的哨兵 —— 见那里的说明。
_TRACE_UNSET: Any = object()

#: `TRAJECTORY_STOP_WAIT_S` 的出厂默认值 —— 仅用于分辨单测改的是哪一份常量。
_TRAJECTORY_STOP_WAIT_DEFAULT_S = 15.0

#: 状态轮询周期 (秒) —— 20ms = 50Hz。**必须自己节流**: SDK 那条路径读的是缓存帧,
#: 不节流的话轮询线程会以 GIL 允许的最高速率空转 (实测能把整套用例拖慢一个量级)。
#: ⚠ 循环体里的 sleep 只保证"周期**不小于**本值" (工作耗时叠加在上面), 这与
#: "不要依赖帧到达速率"是同一个口径 —— 我们是主动方, 不跟固件的 100Hz 对齐。
#: ⚠ 补睡必须用 `time.sleep`, 不要用 `Event.wait`: Windows 的等待对象粒度是系统
#: tick(默认 15.6ms), 20ms 会被抬到 ~31ms ⇒ 50Hz 掉成 ~33Hz (见 `_poll_loop`)。
POLL_PERIOD_S = 0.02

#: 状态推送节流 (秒) —— 20ms = 50Hz, 与轮询同频。
#:
#: ⚠ 这里**不能**按"10Hz 够用"来定 —— 上一版就是 0.1, 那是个**真回归**: 旧客户端
#: 给 3D 预览单独留了一条直读 SDK 缓存的 60Hz 快通道, 而新架构下前端读不到那个缓存,
#: 只能吃本推送 ⇒ 10Hz 会让 3D 孪生明显发卡, 而"状态与 3D 实时刷新"是这一版的明确目标。
#: 代价可忽略: 回环上一个状态帧约 400B (7 轴), 50Hz ≈ 20KB/s; 且前端自己把 **React
#: 通知**节流在 20Hz (`ArmClient.STATE_NOTIFY_INTERVAL_MS`), 提速率只喂给 3D 那条
#: 快订阅, 不会让整页重渲染。该判据由 `test_state_push_rate_feeds_the_3d_preview` 钉住。
#: ⚠ **状态串变化 / 故障变化一律立即推** (见 `_poll_loop`), 节流只管"同样内容重复推"。
STATE_PUSH_INTERVAL_S = 0.02


#: 采样记录的抽稀间隔 (秒)。50Hz 的状态轮询**不是**日志: 每一拍都写一条, 5MB 的文件
#: 几分钟就见底, 而操作员真正要读的是事件。1Hz 足够画出趋势与"那一刻的读数"; 完整的
#: 20Hz 采样仍由页面写在自己的采样表里 (见 `telemetryRecorder`)。
SAMPLE_RECORD_INTERVAL_S = 1.0

#: 链路"没声音"多久即判为断 (秒) —— 判据是**固件那条 100Hz 被动状态流的到达时刻**。
#:
#: 为什么必须由守护进程自己判: `_status` 从前只记"上次握手成功", 而 50Hz 轮询读的是
#: SDK 的**缓存帧** (不发串口帧) ⇒ 设备一拔/一复位, 状态帧不再到达, 缓存却永远回最后一
#: 帧好数据: 顶栏一直绿着、数字冻住, 直到某条命令被拒才发现 (issue #48)。
#:
#: 取 2.0s 的理由 (不是随手取的): 被动流是 100Hz (10ms 一帧), 2s = **连续丢了约 200
#: 帧**。它要同时满足两头 —— 短到操作员几秒内就看见故障, 长到不会把一次调度抖动
#: (负载/GC 造成的几百毫秒停顿) 误判成断线。判据用 SDK 记的**到达时刻**
#: (`Msg.timestamp`), 那是它的读线程在收帧时写的, 所以"本进程这一拍被拖慢"不会误判。
#: ⚠ 唯一的例外是固件整扇区擦写 (那条路会**故意**停流) —— 见 `FLASH_STALL_GRACE_S`。
LINK_STALE_AFTER_S = 2.0

#: 断线自愈的两次尝试间隔 (秒) 与总窗口 (秒)。
#:
#: 窗口**有界**是刻意的: 板子重新枚举通常一两秒就回来, 但"操作员故意拔了线就走开"
#: 不该让守护进程永远在后台攥着这个口。窗口用尽后如实上报 (见 `_recover_link`), 由
#: 操作员决定是否重连 —— 这正是 issue #48 接受的两条出路 ("自愈, 或者明确告诉人")。
RECONNECT_PERIOD_S = 1.0

#: 运动命令超时后的"结果未知"窗口 (秒)。SDK 的 `_arrive` 只是**停止等待**, 并不
#: 叫停机械臂; 一条超时的 movej/home 可能仍在走。此时立刻把 `motion_in_flight`
#: 清零会让顶栏报 ready、并放行下一条运动 —— 与物理事实相反。
#: 处理: 超时后继续按"运动中"对待, 直到**连续观察到静止帧**或本窗口耗尽。
MOTION_UNKNOWN_MAX_S = 30.0
#: 判"真的停了"的连续静止采样数与最短观察时长 (秒)。
#: ⚠ 旧值 3 拍 = 60ms 太短: 慢速段上三拍的位置差可以刚好落在阈值内, 于是
#: "结果未知"被提前清掉、下一条运动在臂还在走时放行。至少 5 拍 (~100ms) 才清。
MOTION_UNKNOWN_SETTLE_FRAMES = 5
MOTION_UNKNOWN_MIN_STILL_S = 0.1
#: 静止判据的速度阈值 (rad/s) —— 与 SDK `_arrive`/`_wait_settled` 的 `dq_tol`
#: (0.10 rad/s) 同口径; 每拍位移阈值 = 速度 × 实际采样间隔 dt。不能用固定
#: 0.001 rad: 那是按 SDK 100Hz 帧周期算的, 而这里轮询是 50Hz 且会被调度拖慢。
MOTION_UNKNOWN_SPEED_RAD_S = 0.10
#: 速度判据的额外容差 (rad): 吸收浮点误差与轮询节拍抖动。
MOTION_UNKNOWN_STEP_TOL_RAD = 5e-4
RECONNECT_WINDOW_S = 60.0

#: 固件 `home` 的关节速度是写死的 **0.10 rad/s**（SDK `Arm.home` 的文档）。
#: 主机等多久必须按**当前姿态到零位的行程**算，不能像 `movej` 那样固定 15s：
#: 折叠姿态回零可能要 30s+，固定值会把一次正常的回零报成 `MotionTimeoutError`
#: （现场日志：16:08:20 开始，16:08:35 报超时，手臂其实还在走）。
HOME_SPEED_RAD_S = 0.10
#: 回零等待的下限（与旧行为一致）与上限（约 5.5 rad 行程 + 余量）。
HOME_TIMEOUT_MIN_S = 15.0
HOME_TIMEOUT_MAX_S = 60.0
#: 到位判据要连续静止若干帧，另给启停/调度留余量。
HOME_TIMEOUT_MARGIN_S = 5.0

#: `move_path` 等待预算的下限 (秒)。SDK 的 `Arm.move_path` 用 `arm.move_timeout`
#: (默认 15s) 同时等 `0x4E` 应答与 `_wait_settled` 停稳: 32 个路点在 50% 速度下
#: 可以明显超过 15s, 固定 15s 会把一次正常运动误报成 `MotionTimeoutError`
#: (进而落进"结果未知")。调用期间临时把 `arm.move_timeout` 抬到至少这个值,
#: 结束时 (finally) 恢复。与 server 的 `MOVE_PATH_COMMAND_TIMEOUT_S` (180s) 配套。
MOVE_PATH_TIMEOUT_MIN_S = 120.0

#: 固件关节速度上限（1.12.3 的 `speed_limit`：J1/J2=2.0、J3/J4=1.75、
#: J5–J7=2.0 rad/s）里的最小值。`movej_sync` 由最慢轴决定整条轨迹时长，
#: `movej` 的最慢轴同样是耗时上界；统一按 1.75 rad/s 估只会偏大、不会偏小。
#: 10% 倍率下 J4 从 -3.07 到 0 的 3.07 rad 行程约 17.5s，已超过 SDK 默认的
#: `move_timeout=15s`；就绪姿态走全局滑条（最低 1%）时更长。
MOVEJ_SPEED_LIMIT_RAD_S = 1.75
#: 关节运动等待预算的启停/调度余量（秒）。
MOVEJ_TIMEOUT_MARGIN_S = 5.0


def joint_move_timeout_s(current: Any, target: Any, current_q: Any,
                         speed: Any) -> float:
    """`movej` / `movej_sync` 的 SDK 等待预算 —— 按最大关节行程与倍率算。

    `current` 是 `arm.move_timeout` 的当前值（缺省/非法时按 0 处理）；只升不降，
    尊重调用方设得更大的值。`current_q` 与 `target` 轴数不一致（或还没收到状态帧）
    时按“起点可能在目标反方向 π 之外”保守估计。速度非法或为 0 时不抬高预算，
    保持原有行为（SDK 会自己校验或等待默认值）。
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


def _move_path_timeout_s(current: Any) -> float:
    """`move_path` 期间给 SDK 的等待预算 —— 至少 :data:`MOVE_PATH_TIMEOUT_MIN_S`。

    `current` 是 `arm.move_timeout` 的当前值 (缺省/非法时按 0 处理)。只升不降:
    调用方如果自己把 `move_timeout` 设得更大, 尊重它。
    """
    try:
        base = float(current)
    except (TypeError, ValueError):
        base = 0.0
    return max(base, MOVE_PATH_TIMEOUT_MIN_S)


def _home_timeout_s(state: Any) -> float:
    """按 `max|q| / 0.10 rad/s + 余量` 算回零要等多久，夹在 [15, 60] 秒。

    `state` 为 `None` 或没有 `q`（还没收到状态帧）时退回下限：那说明连接本身
    可能有问题，保持旧的 15s，不把等待拉长。全部关节同时回零，最慢的那根轴
    决定完成时间，所以取 `max` 而不是求和。
    """
    q = getattr(state, "q", None) if state is not None else None
    if not q:
        return HOME_TIMEOUT_MIN_S
    travel = max(abs(float(v)) for v in q)
    return min(HOME_TIMEOUT_MAX_S,
               max(HOME_TIMEOUT_MIN_S,
                   travel / HOME_SPEED_RAD_S + HOME_TIMEOUT_MARGIN_S))


def exit_zero_g_and_hold(arm: Any, timeout: float = 1.0,
                         speed: float = 0.15) -> Any:
    """退出零重力后补一条零位移 `movej`，把臂留在持位态。

    `zero_g_stop()` 只发一帧 off，之后没有命令；固件 0.1s 命令看门狗会进入
    fail-soft hold（tau=0, kp=0.6×），臂按 `G/(0.6·kp)` 下沉/抖动。显式退出不是
    PC 掉线，退出后应保持。轮询状态直到离开 ZERO_G；若落到 INIT 且使能、实测 q
    有效，就 `movej` 到当前实测 q —— 固件切到 MOVE_J 后每拍自动 kick 看门狗并
    持续给重力前馈。若已是 MOVE_J（越限回程已启动）或超时仍为 ZERO_G，不再发
    movej。`zero_g_stop` / `movej` 异常原样上抛。
    """
    arm.zero_g_stop(True)
    deadline = time.monotonic() + max(0.0, float(timeout))
    st = None
    while True:
        raw = arm.get_state()
        st = getattr(raw, "value", raw)
        if getattr(st, "mode_name", None) != "ZERO_G":
            break
        if time.monotonic() >= deadline:
            return st
        time.sleep(0.01)
    if (st is not None and getattr(st, "mode_name", None) == "INIT"
            and getattr(st, "enabled", False)):
        try:
            q = [float(j.q) for j in (getattr(st, "joints", None) or [])]
        except (AttributeError, TypeError, ValueError):
            q = []
        n = int(getattr(arm, "n", 0) or 0)
        if q and (not n or len(q) == n) and all(math.isfinite(v) for v in q):
            with _sdk_motion_lock(arm):
                return arm.movej(q, speed=speed)
    return st

#: 会触发**固件整扇区擦写**的命令 —— 擦写窗口里 CPU 取指停顿, 100Hz 被动状态流会**断**,
#: 但链路是好的。判活必须给这段时间让路, 否则"保存参数"会被读成"设备掉了"。
#:
#: 依据在 SDK 自己的取证里 (`cart.py` 那段 `12.0 s ≈ 3 + 8 + 1`): 固件自述擦写"~1s CPU
#: 全停" (`usb_cmd.c:1272`), 同一件事在另两处按 ~1.86s 记; 而**上界**来自它给擦写开的
#: 看门狗豁免 `hw_watchdog.h:28` —— 整扇区擦除期间 IWDG 被放宽到 **~8s**, 超过它固件自己
#: 就复位了 (那属于"再也回不来", 不是这里要放过的形状)。
FLASH_STALL_COMMANDS = frozenset({"save_params", "reset_factory_params"})

#: 擦写停滞的让路窗口 (秒) —— 取 12s (SDK 那条 `3 + 8 + 1` 的量级: 固件停滞上界 ~8s,
#: 加应答与主机取帧的余量)。
#:
#: ⚠ 为什么从**命令返回之后**才算起: `0x25`/`0x36` 的 ACK 只表示**受理**, 擦写在 main
#: 循环里做 (桩与固件同语义)。所以窗口在派发前先落一次 (命令挂住/在途中擦写已经开始),
#: 命令返回后再落一次 (真正的擦写通常在这一段)。
#: 代价说清楚: 这 12s 内"没人跟臂说话"的断线只能由别的东西发现 (任何一条命令撞上
#: `TransportError` 都会当场判死, 见 `execute`) —— 而擦写要求失能态, 静默 12s 不危险。
FLASH_STALL_GRACE_S = 12.0

#: 运动类命令 —— 这些在途时, 新的运动命令立刻被拒 (计划 2 节原则 3)。
#: ⚠ `trajectory_replay` 也在其中: 100Hz 流式回放期间任何别的运动都不许插进来,
#: 包括带 `supersede` 的 `movej`/`movej_sync` (见 `_execute_command` 的显式检查)。
#: ⚠ `estop`/`disable`/`zero_g_stop` **不在此列**: 降能量方向的动作永远可达,
#: 这正是原则 4 要的 (急停不能因为"运动互斥"而被挡住)。
MOTION_COMMANDS = frozenset({"home", "movej", "movej_sync", "movel", "move_path",
                             "trajectory_replay", "joint_jog_start"})

#: Joint zero-calibration commands (issue #273).  While a zeroing job is active
#: these are the only non-energy commands admitted; every other command is
#: refused with MotionBusyError so nothing else drives the arm concurrently.
ZEROING_COMMANDS = frozenset({
    "zero_state", "zero_auto", "zero_manual_start", "zero_jog",
    "zero_manual_write", "zero_manual_cancel", "zero_home", "zero_stop",
})

#: 回放后的 follow 保持保活期间**仍可执行**的命令 —— 只读查询与不切换控制模式的
#: 参数写入 (固件对它们都不清 joint_follow 会话, 也不会与保活线程抢伺服环)。
#: 其余命令 (运动/零重力/使能/故障/失能/录制/升级等) 执行前先停保活再下发。
FOLLOW_HOLD_KEEP_COMMANDS = frozenset({
    "list_ports", "get_tcp", "ik", "get_joint_params", "get_ff_vec",
    "get_ff_scalar", "get_gravity", "kin_bench", "license",
    "set_speed", "set_payload", "set_gravity_vector", "set_gravity_scale",
    "set_inertia_scale", "set_joint_param", "set_joint_limits",
    "trajectory_stop", "trajectory_record_stop",
    "joint_jog_stop",
    "firmware_inspect", "firmware_status",
})

#: 标零完成后的「保持」期间仍可与 MIT 保持流并行的命令 —— 只读查询、参数读写
#: 与调参/模型操作 (都不切换控制模式, 也不会与保持流抢伺服环)。软限位在进入保持时
#: 已恢复, 所以控制页与调参页读到的是真实限位。
ZEROING_HOLD_KEEP_COMMANDS = FOLLOW_HOLD_KEEP_COMMANDS | frozenset({
    "get_joint_motion", "set_joint_motion",
    "tuning_catalog", "tuning_snapshot", "get_ff_mask", "set_ff_mask",
    "set_ff_vec", "set_ff_scalar", "ff_preset", "tuning_preset_preview",
    "tuning_apply_snapshot", "tuning_export", "tuning_hyy_preview",
    "tuning_hyy_apply", "model_probe", "model_get", "model_set_body",
    "model_set_jm", "model_status",
})

#: 标零保持期间直接驱动机械臂的命令 —— 在真正下发 SDK 运动前释放保持会话
#: (停保持流 + 恢复软限, 不失能), 让该命令立即接管已使能的机械臂, 与回放后的
#: follow 保持交棒同一条路。
ZEROING_HOLD_HANDOFF_COMMANDS = frozenset({
    "home", "movej", "movej_sync", "movel", "move_path", "stop_jog",
    "zero_g_start", "trajectory_replay", "joint_jog_start",
})

#: 标零软限位恢复未确认时仍被拒绝的命令（普通运动接管与录制）。
#: 停止/失能等 ENERGY_DOWN_COMMANDS 与只读命令不在此列，始终可用。
ZEROING_LIMITS_FAULT_BLOCKED_COMMANDS = MOTION_COMMANDS | frozenset({
    "stop_jog", "zero_g_start", "trajectory_record", "save_params",
})

#: 只读、可运动并行的查询 —— 走 `_read_executor`, 不排在在途运动后面。
#:
#: 目前只有 `get_tcp`: 位姿轮询是 UI 的"数字反馈", 运动期间正需要它; 而它不改变
#: 机器状态, SDK 的应答队列按帧 id 区分, 与 `movej`/`home` 并发是安全的。
#: ⚠ `movel` 是例外: `move_l(wait=True)` 收尾时自己会调一次 `get_tcp`, 两条同名
#:   命令并发时线上无法配对 ⇒ 由 `_tcp_gate` 单独串行 (见 `Session.__init__`)。
#: ⚠ 别顺手把 `get_joint_params`/`get_ff_*` 加进来: 那些是低频配置读取, 串在命令
#:   通道上没有危害; 而每多一条并发写者, 就要多论证一次它与固件应答 FIFO 的关系。
READ_COMMANDS = frozenset({"get_tcp"})

#: 只读参数快照 —— 走 `_readback_executor`, 不排在在途运动后面。与 10Hz `get_tcp`
#: 分通道, 一次约 90 次串行往返的快照不冻结位姿轮询。
READBACK_COMMANDS = frozenset({"tuning_snapshot"})

#: 读写参数/模型的命令 —— 它们共享同一批 SDK 应答队列 (0x24/0x2B/0x2C/0x0E/0x34
#: 等); `READBACK_COMMANDS` 走独立通道后, 靠 `_param_gate` 与 `_executor` 互斥,
#: 否则同名命令写前清队会吃掉对方的应答。
PARAM_MODEL_COMMANDS = frozenset({
    "get_joint_params", "set_joint_param", "set_joint_limits",
    "get_joint_motion", "set_joint_motion", "save_params",
    "reset_factory_params", "tuning_snapshot", "get_ff_mask", "set_ff_mask",
    "set_ff_vec", "set_ff_scalar", "ff_preset", "tuning_preset_preview",
    "tuning_apply_snapshot", "tuning_export", "tuning_hyy_preview",
    "tuning_hyy_apply", "model_probe", "model_get", "model_set_body",
    "model_set_jm", "model_commit", "model_revert", "model_status",
    "set_payload", "set_gravity_scale", "set_inertia_scale",
    "set_gravity_vector", "get_ff_vec", "get_ff_scalar", "get_gravity",
})


def is_gripper_command(method: str) -> bool:
    """`gripper.` 前缀是夹爪命令的唯一判据 (与 `server` 的分流同一口径)。"""
    return method.startswith("gripper.")

#: 运动中**允许接管**的动作 —— 目前只有"松开点动盘时受控停住"。
#:
#: `stop_jog` 发一条 `movej` 到**最近的关节角**; 固件收到新的 `movej` 会先
#: `cart_invalidate_before_motion()` 作废在途笛卡尔规划, 然后从当前状态收口 ——
#: SDK 文档把这条语义称为"受控接管", 比 `estop`(丢位置环) 温和, 比等 16×步长
#: 的续段走完安全。
#: ⚠ 它必须**不排在**在途运动后面, 所以走自己的执行器; 也**不能**与急停抢
#: `_safety_executor` —— 操作员松手后立刻按 STOP 时, 急停仍要最先可达。
#:
#: `trajectory_stop` / `trajectory_record_stop` 同理: 回放/录制阻塞在各自的
#: 执行器上时, 停止请求必须立刻执行 (置取消事件并等收尾), 不能排在后面。它们
#: **不碰 SDK**, 所以放在这条通道上不会与在途运动抢串口。
TAKEOVER_COMMANDS = frozenset({"stop_jog", "trajectory_stop",
                               "trajectory_record_stop", "joint_jog_stop"})

#: 降能量方向的安全命令 —— 不仅豁免运动互斥, 还**不排在**普通命令的执行器后面。
#:
#: ⚠ 光"不在 `MOTION_COMMANDS` 里"是不够的: 所有 SDK 调用原本共用同一条单线程
#: 执行器, 而 `movej`/`movel`/`home` 会阻塞到`move_timeout` (真机默认 15s) 甚至更久。
#: 于是急停虽然过了互斥判定, 却仍要**排队**等运动结束 —— 实测按住 2s 的 movej 时
#: `estop` 要等 1.8s 才返回。这与计划 3.2「永远可达」直接冲突。这组命令改走
#: `_safety_executor`, 与普通命令**并行**执行。
#: ⚠ SDK 侧本来就为这种并发留了口子: `emergency_stop`/`disable` 明确**不取**
#: `_cart_serial` 锁 (见 litearm-python `arm.py` 的锁序说明), 就是为了让持锁者
#: 阻塞到 `move_timeout` 时它们仍然可达。
#: ⚠ 只收**安全动作**: `zero_g_stop` 虽然也降能量, 但它会改写会话自己的零重力记录
#: (`_note_zero_g`), 与状态轮询共享状态, 不放进这条并行通道。
ENERGY_DOWN_COMMANDS = frozenset({"estop", "disable"})

#: 固件升级（USB DFU）相关命令 —— 与臂的命令空间分开看。
FIRMWARE_COMMANDS = frozenset({"firmware_inspect", "firmware_upgrade",
                               "firmware_status", "firmware_cancel"})

#: **不依赖机械臂会话**的命令。DFU 期间恰恰没有会话（设备在 ROM bootloader 里），
#: 而"看一眼进度""取消"必须仍然可用 —— 否则升级一开始，界面就再也问不动守护进程了。
#: ⚠ `firmware_upgrade` **不**在这里: 它要先失能、再交棒, 必须有活着的会话。
SESSION_FREE_COMMANDS = frozenset({"firmware_inspect", "firmware_status",
                                   "firmware_cancel",
                                   "zero_state",
                                   # 选端口**发生在连接之前**: 连接判定在这里会
                                   # 把"这台机器上有哪些口"变成一句"请先连接设备",
                                   # 而那正是操作员此刻做不到的事。
                                   "list_ports",
                                   # 参数目录是静态数据, 没连机械臂也能看。
                                   "tuning_catalog"})

#: 等 `0483:DF11` 枚举出来的上限 (秒)。固件侧从登记到交棒的上界是 100ms, 但 USB
#: **重枚举**要时间 —— 这里等的是枚举, 不是等固件。
DFU_APPEAR_TIMEOUT_S = 10.0

#: 烧完等 CDC 回来并重建会话的上限 (秒)。刻意短于自愈窗口 (60s): 这一步失败要
#: **尽快**告诉操作员"镜像已经写进去了, 只是没接回来", 而不是让他对着进度条干等。
UPGRADE_RECONNECT_WINDOW_S = 30.0

#: 失能之后等状态帧确认 `enabled == False` 的上限 (秒)。
#:
#: ⚠ 不能只发 `disable()` 就往 DFU 跳: SDK 的 `enter_dfu()` 会**现读一帧状态**做
#: 使能态预检, 而那一位要等固件的下一帧才更新。不确认就跳, 会随机撞上
#: `ERR{0x15,0x03}`, 表现为"升级偶发失败"。
UPGRADE_DISARM_TIMEOUT_S = 3.0

#: 上传镜像的 base64 上限 (字节)。1MB Flash 的固件 base64 后约 1.4MB, 4MB 已是余量。
#: 超限要**回一条可读的错误**, 不能让 WS 层直接掐断 —— 掐断的话界面只会看到断连。
MAX_IMAGE_B64 = 4 * 1024 * 1024

#: 调参预设 / HYY 配置文件的内联文本上限 (字节)。没有本地窗口时页面用浏览器选文件、
#: 把文本发给 daemon 解析; 这类文件只有几 KB, 1MB 已是余量。
MAX_TUNING_SOURCE_BYTES = 1024 * 1024

#: 记住的已校验镜像份数 (按上传顺序淘汰)。升级只用最后一次上传, 但留几份便于
#: 操作员在"选错了"之后退回去重试, 不必重新上传 (一个大文件 base64 要几 MB)。
KEEP_INSPECTED_IMAGES = 3

#: 命令白名单 —— (方法名 → 中文说明)。**唯一**的准入判据: 表里没有的一律
#: `UnknownCommandError`, 不接受任意方法调用 (计划 3.2)。
COMMANDS: Dict[str, str] = {
    # ---- 设备发现 (界面上的端口下拉; 没连也能问, 见 SESSION_FREE_COMMANDS) ----
    "list_ports": "枚举本机可能的机械臂串口 (STM32 CDC 排最前) → [path, …]",
    "enable": "使能全关节 (arm.enable)",
    "disable": "失能 (arm.disable)",
    "estop": "急停, 降能量方向永远可达 (arm.emergency_stop)",
    "clear_faults": "清故障 (arm.clear_faults)",
    "reset": "复位 (arm.reset)",
    "home": "固件低速度回零 (arm.home)",
    "movej": "关节运动 (arm.movej)",
    "movej_sync": "同步关节运动: 全关节同一拍到达 (arm.movej_sync)",
    "movel": "笛卡尔直线 (arm.move_l)",
    "move_path": "笛卡尔多路点 (arm.move_path, 1..32 个位姿)",
    "trajectory_replay": "回放示教轨迹: 100Hz joint_follow 流式跟踪 "
                         "(samples 为 [{t, q, dq}], speed 0.1..2.0)",
    "trajectory_stop": "停止轨迹回放: 置取消并等待回放收尾 (不碰 SDK)",
    "trajectory_record": "录制示教轨迹: 零重力下以 100Hz 采样 SDK 关节状态帧, "
                         "停止后返回 {samples: [{t, q, dq}], count, durationMs}",
    "trajectory_record_stop": "停止轨迹录制: 置取消并等待录制收尾 (不碰 SDK)",
    "joint_jog_start": "关节连续点动: daemon 侧 100Hz joint_follow 流 "
                       "(joint 0 基, sign ±1, speed 0..0.1)",
    "joint_jog_stop": "停止关节连续点动: 置取消并等待收流 (不碰 SDK)",
    "stop_jog": "受控停止点动: movej 到最近一帧状态的关节角 (作废在途笛卡尔规划)",
    "set_speed": "全局调速 0-100 (arm.set_speed)",
    "get_tcp": "当前末端位姿 (arm.get_tcp)",
    "ik": "逆解 (arm.ik)",
    "zero_g_start": "进入拖动示教 (arm.zero_g_start)",
    "zero_g_stop": "退出拖动示教 (arm.zero_g_stop)",
    # ---- 关节级参数 (控制页的滑条量程 / 设置页的增益与限位都要用) ----
    "get_joint_params": "读回全部关节参数: kp/kd/tau_max/软限位 (逐轴 N 次往返)",
    "set_joint_param": "改写单关节 MIT 刚度/阻尼/力矩钳幅 (RAM, 须 save_params 才持久化)",
    "set_joint_limits": "改写单关节软限位 (RAM, 须 save_params 才持久化)",
    "get_joint_motion": "读回单关节运动限制 speed_limit/vel_max/acc_max/jerk (0x0E, RAM-only)",
    "set_joint_motion": "改写单关节运动限制 (0x0D, RAM-only; 重启回固件默认)",
    "save_params": "把当前参数持久化到 flash (固件要求失能态)",
    "reset_factory_params": "恢复出厂参数 (固件要求失能态)",
    # ---- 参数调参 (0x26/0x27/0x28 + 读回 0x2B/0x2C) ----
    "tuning_catalog": "参数目录 (双语静态数据; 会话无关)",
    "tuning_snapshot": "读回板子支持的整套参数 + 运动限制 + 模型导入能力 (0x24/0x2B/0x2C/0x0E/0x34)",
    "get_ff_mask": "读回前馈使能位 (0x2C item 9)",
    "set_ff_mask": "写前馈使能位 (0x27, 0..0x1FF)",
    "set_ff_vec": "写 0x26 向量 (item + 7 值, 一次写满 7 关节)",
    "set_ff_scalar": "写 0x28 标量 (item + sub + 值)",
    "ff_preset": "前馈预设 (0x31: 0 全关 / 1 出厂 / 2 全开)",
    "tuning_preset_preview": "解析 YAML/JSON 预设并与当前设备值做 diff (不写设备)",
    "tuning_apply_snapshot": "下发整套参数快照 (只写与当前值不同的组; 可选固化 flash)",
    "tuning_export": "把当前参数导出为 YAML 文本",
    "tuning_hyy_preview": "解析 HYY DeviceConfig.yaml, 映射/校验并返回 diff 与未映射清单 (不写设备)",
    "tuning_hyy_apply": "应用 HYY 辨识结果: 摩擦三元组 → 模型帧 → commit → 读回比对 → 可选固化",
    # ---- 动力学模型在线导入 (0x30/0x32/0x33/0x34/0x37/0x38) ----
    "model_probe": "探测固件是否支持模型在线导入 (0x34)",
    "model_get": "读回生效模型 body[9] + jm[7] + 状态 (0x34/0x35/0x38)",
    "model_set_body": "写模型暂存区 body (0x30, 不生效)",
    "model_set_jm": "写模型暂存区 jm (0x33, 不生效)",
    "model_commit": "提交模型暂存区 (0x32, 须失能态)",
    "model_revert": "回退模型到出厂编译期常量 (0x37, 只动 RAM, 须失能态)",
    "model_status": "读模型状态 override/staged_mask/dirty (0x38)",
    # ---- 载荷 / 前馈系数 / 固件自检 (计划第 5 节列为「有对应, 直接接线」) ----
    "set_payload": "设末端载荷质量与质心 (前馈 item 4/5)",
    "set_gravity_scale": "设重力前馈系数 (前馈 vec item 7, 7 值)",
    "set_inertia_scale": "设惯量前馈系数 (前馈 vec item 8, 7 值)",
    "set_gravity_vector": "设重力方向向量 (前馈 scalar item 6, 3 值)",
    "get_ff_vec": "读回前馈向量 (item 7=重力系数 / 8=惯量系数)",
    "get_ff_scalar": "读回前馈标量 (item 4=载荷质量 / 5=质心 / 6=重力向量)",
    "get_gravity": "读固件动力学模型在给定关节角下的重力项 G(q) (0x39, 纯读) —— "
                   "安装方向下发后的\"真的进了模型\"自检用它, 省略 q 则用最近一帧状态的姿态",
    "kin_bench": "固件运动学自检 + 链路诊断计数",
    # ---- 授权/激活 (只读那一半; 提交凭据要等凭据格式定稿, 见 docs/ACTIVATION.md) ----
    "license": "读设备授权记录: 是否已激活 + 设备 UID (arm.license) —— "
               "**未激活是一种状态, 不是错误**",
    # ---- 激活 (写入; 在线领凭据) ----
    "activate": "把注册信息提交给激活服务, 拿回本机凭据并写入设备 "
                "(唯一出网的设备命令; 须失能态)",
    # ---- 固件升级 (USB DFU; 路线 A) ----
    # ⚠ 这四条**不走** `_run_command`: 升级会把设备从应用态交出去 (进 ROM
    #   bootloader), 而 `_executor` 是给"还在应用态的臂"准备的单线程串行域。
    #   见 `_begin_upgrade` / `_run_upgrade`。
    "firmware_inspect": "离线解析并校验一份固件镜像 (.hex/.bin), 返回摘要与 token "
                        "(不碰设备; 覆盖受保护区 6+7 的镜像直接拒绝)",
    "firmware_upgrade": "开始固件升级: 失能 → 进 DFU → 擦写+读回校验 → 复位 → 重连 "
                        "(进度与结果走 firmware_progress / firmware_result 帧)",
    "firmware_status": "查当前升级进度快照 (会话无关; 界面重连后用它恢复)",
    "firmware_cancel": "请求取消升级 (只在可取消的相位生效; 进入擦写后无效)",
    # ---- 关节标零 (issue #273): 引擎在 litearm_auto_zero 库, 由 ZeroingManager 驱动 ----
    "zero_state": "查标零作业快照 (会话无关; 界面重连后用它恢复)",
    "zero_auto": "开始自动标零: 逐轴顶向硬限位并写入新零点 "
                 "(axes 可选, 默认 J7→J1; v_seek 可选 0.02–3.0 rad/s, "
                 "默认 0.3; 进度走 zero_state 帧)",
    "zero_manual_start": "开始手动标零: 整臂保持并松开指定关节 "
                          "(axis 1..7; v_seek 可选 0.02–3.0 rad/s 点动速度, "
                          "默认 0.3)",
    "zero_jog": "手动标零点动方向 (-1/0/1; 按住反复发送, 松开/停止发 0)",
    "zero_manual_write": "把手动标零关节的当前位置写成零点",
    "zero_manual_cancel": "取消手动标零并失能整臂",
    "zero_home": "以当前速度把整臂移回 0 rad 并保持 "
                 "(v_seek 可选 0.02–3.0 rad/s, 默认 0.3)",
    "zero_stop": "停止标零并失能整臂 (已有结果保留; 降能量方向, 走安全执行器)",
}


def find_cdc_port() -> Optional[str]:
    """SDK 的 CDC 自动发现 (`find_cdc_port`), 找不到时返回 `None`。

    单独包一层是为了让**测试**能替换它 (会话构造时 port 为空 ⇒ 走这里),
    而不必去 monkeypatch SDK 自己的模块名。
    """
    return litearm.find_cdc_port()


def build_fake_transport_factory(*, activated: bool = True):
    """`--fake` 模式的注入工厂 —— 延迟 import, 免得生产运行也拖着 `litearm.testing`。

    签名契约 (`litearm-python/tests/conftest.py` 的 `fake_transport_factory` 与
    `Arm.connect()` 里的调用点 `(self._transport_factory or SerialTransport)(p)`):
    工厂只接收**一个位置参数** = 端口字符串。

    ⚠ 固件版本字面量取 `Litearm1.8.0-7J` + `n=7`: `connect()` 会校验版本约定
    (`Litearm<主.次.修>-{7J|1J}`) 且 `1.8.0 >= MIN_FW (1.5.0)`; `n=7` 让桩固件
    在装配时就把关节数定成 7 (整臂), 于是 `movej` 的 arity 校验一次到位。

    `activated=False` 把假设备变成**未激活**的一台 (`--fake-unactivated`): 授权记录照回
    (含 UID), 但 `ENABLE` 会被拒 `ERR{0x10,0x08}` —— 于是"未激活"整条界面路径 (授权面板、
    注册表单、使能被拒的提示) 在没有硬件时也能走一遍。

    ⚠ **桩固件的 `G(q)` 不认 gravity 向量** (见 `litearm.testing`: 它只为断言帧格式,
    不做 RNEA)。真固件则相反 —— `dyn_gravity` 读的就是 `params.gravity` (0x28 item 6),
    真机实测把 9.81 改成 4.0 时 G(q) 各轴等比缩小。于是「安装方向」下发后的自检
    (写前/写后各读一次 G(q), 变了才算真的进了模型) 在 `--fake` 下**必然**报
    "G(q) 没有按预期变化" —— 那是假件的缺陷, 不是操作员的。这里补上: G(q) 按当前
    gravity 向量重算 (见 `_StudioFakeTransport`), 并让假设备出厂就是正装。
    """
    from litearm import _protocol as P
    from litearm.testing import FakeTransport
    from litearm.testing import _status as _fake_status

    class _StudioFakeTransport(FakeTransport):
        """`--fake` 用的假传输 —— 在 SDK 桩上补齐两条 Studio 需要的固件行为。

        1. **gravity 出厂值** 是 `(0, 0, -9.81)`（真固件 `params`/`flash_store` 的
           默认值）。SDK 桩的标量表初始为空 ⇒ item 6 读回 `[0,0,0]`，而 `[0,0,0]`
           不是一个装向；「安装方向」页会一直说"尚未读取"。
        2. **`G(q)` 跟着 gravity 向量走**。桩的 G 只跟姿态/机身质量有关；这里把它乘上
           gravity 在一个固定"力臂方向"上的分量（三轴不同权重）—— 不是 RNEA，但保证
           "方向或量级变了 ⇒ G(q) 变；写同值 ⇒ G(q) 不变"，也就是自检需要的那条判据。

        ⚠ 重写在 `_push`（帧**入队之前**），不是 `write_frame` 返回之后：SDK 的读线程
           会并发地 `pop` 这个队列，事后再改就可能改到已经被取走的那一帧。
        """

        #: 真固件的 gravity 出厂值 (m/s²)。
        _DEFAULT_GRAVITY = (0.0, 0.0, -9.81)

        #: 每个关节的代表力臂方向 —— 只要这 7 个方向张满 x/y/z，任何重力方向变化都会
        #: 改变至少一个关节的 G。写同值不会变。
        _LEVER = (
            (1.0, 0.0, 1.0),
            (0.0, 1.0, 1.0),
            (-1.0, 0.0, 1.0),
            (0.0, -1.0, 1.0),
            (1.0, 1.0, 1.0),
            (-1.0, 1.0, 1.0),
            (1.0, -1.0, 1.0),
        )

        #: Firmware 1.14.3 supported readback items (probed via 0x2B / 0x2C).
        _VEC_SUPPORTED = frozenset(range(1, 12)) | frozenset(range(15, 32))
        _SCALAR_SUPPORTED = frozenset(range(1, 9)) | frozenset({9, 11, 17, 18, 32, 33, 34})

        #: Firmware 1.14.3 defaults for the tuning page (template values).
        _VEC_DEFAULTS = {
            1: [0.0] * 7,
            2: [40.0, 40.0, 25.0, 25.0, 10.0, 10.0, 10.0],
            3: [20.0, 20.0, 6.0, 6.0, 4.0, 3.0, 3.0],
            4: [200.0, 200.0, 150.0, 150.0, 100.0, 60.0, 20.0],
            5: [2.0, 2.0, 2.0, 2.0, 2.0, 3.0, 1.0],
            6: [19.5, 19.5, 5.25, 5.25, 1.0, 1.0, 1.0],
            7: [1.0] * 7,
            8: [1.0] * 7,
            9: [0.7516675846, 0.6422411449, 0.198322635, 0.2568607392,
                0.0291239433, 0.0843532073, 0.0420698459],
            10: [1.2365977725, 2.2810411248, 0.3937211882, 0.5860973702,
                 0.0939571985, 0.1179036092, 0.0771025486],
            11: [-1.2027613259, -1.6098626827, -0.4179275663, -0.4929894835,
                 -0.0984806607, -0.0867767902, -0.0788818003],
            15: [6.0, 6.0, 6.0, 6.0, 0.0, 0.0, 0.0],
            16: [0.6] * 7,
            17: [100.0] * 7, 18: [5.0] * 7, 19: [8.0] * 7,
            20: [0.05] * 7, 21: [0.3] * 7, 22: [1.5] * 7,
            23: [5.0] * 7, 24: [5.0] * 7, 25: [5.0] * 7, 26: [20.0] * 7,
            27: [0.6] * 7, 28: [1.0] * 7, 29: [0.1] * 7, 30: [2.0] * 7,
            31: list(tuning_catalog.SPEED_HW_MAX),
        }
        _SCALAR_DEFAULTS = {
            (1, 0): 0.02, (2, 0): 0.02, (3, 0): 60.0, (4, 0): 0.0,
            (5, 0): 0.0, (5, 1): 0.0, (5, 2): 0.0,
            (6, 0): 0.0, (6, 1): 0.0, (6, 2): -9.81,
            (7, 0): 1.0, (8, 0): 0.05, (11, 0): 0.0, (17, 0): 0.8,
            (18, 0): 2.0, (32, 0): 0.10, (33, 0): 0.08, (34, 0): 100.0,
        }

        def __init__(self, *args: Any, **kwargs: Any) -> None:
            super().__init__(*args, **kwargs)
            for item, vals in self._VEC_DEFAULTS.items():
                self.ff_vec.setdefault(item, list(vals))
            for key, value in self._SCALAR_DEFAULTS.items():
                self.ff_scalar.setdefault(key, value)
            self.ff_mask = 0x1BF
            #: 0x0D/0x0E per-joint RAM motion limits (firmware defaults).
            self._motion = [dict(speed_limit=4.0, vel_max=4.0,
                                 acc_max=16.0, jerk=320.0) for _ in range(9)]
            #: [1.12.3] 故障详情注入: 状态帧 bit11 / joint_fault 位图 + 0x51 应答内容。
            self.fault_detail_available = False
            self.joint_fault = 0
            self.fault_detail = (0, 0, [0] * self.n, 0)

        def _ack(self, cmd: int) -> None:
            self._push(P.pack_frame(P.RSP_ACK, bytes([cmd])))

        def _status_frame(self, q, dq=None, mode=1):
            """状态帧带上注入的 joint_fault 位图与 bit11 (故障详情可查)。"""
            tau = self.tau_provider(q) if self.tau_provider is not None else self.tau
            flags = (1 << P.FLAG_ENABLED_BIT) if self.enabled else 0
            if self.fault_detail_available:
                flags |= 1 << P.FLAG_FAULT_DETAIL_BIT
            return _fake_status(
                q, dq=self.dq if dq is None else dq, mode=mode,
                flags=flags, joint_fault=self.joint_fault,
                n=self.n, tau=tau)

        def write_frame(self, cmd: int, payload: bytes = b"") -> None:
            """Handle 0x0D/0x0E and reject unsupported readback items like the board."""
            if self.dfu_gone or cmd in self.unknown_cmds or cmd in self.err_override:
                super().write_frame(cmd, payload)
                return
            if cmd == P.CMD_GET_FAULT:
                with self._tx_lock:
                    self.tx_log.append((cmd, bytes(payload)))
                    self.tx_stamps.append(time.monotonic())
                tick, cause, reasons, drop = self.fault_detail
                rs = [int(r) & 0xFF for r in list(reasons)[:self.n]]
                rs += [0] * (self.n - len(rs))
                self._push(P.pack_frame(
                    P.RSP_FAULT,
                    struct.pack("<I", int(tick))
                    + bytes([int(cause) & 0xFF]) + bytes(rs)
                    + bytes([int(drop) & 0xFF])))
                return
            if cmd in (P.CMD_SET_JOINT_MOTION, P.CMD_GET_JOINT_MOTION):
                with self._tx_lock:
                    self.tx_log.append((cmd, bytes(payload)))
                    self.tx_stamps.append(time.monotonic())
                if cmd == P.CMD_SET_JOINT_MOTION:
                    if len(payload) < 17:
                        self._push(P.pack_frame(P.RSP_ERR, bytes([cmd, 0x01])))
                        return
                    idx = payload[0]
                    sp, vm, am, jk = struct.unpack_from("<ffff", payload, 1)
                    vals = (sp, vm, am, jk)
                    bad = (idx >= self.n or not all(math.isfinite(v) and v > 0 for v in vals)
                           or sp > vm or vm > tuning_catalog.SPEED_HW_MAX[min(idx, 6)]
                           or am > 1000.0 or jk > 10000.0)
                    if bad:
                        self._push(P.pack_frame(P.RSP_ERR, bytes([cmd, 0x02])))
                        return
                    self._motion[idx].update(speed_limit=sp, vel_max=vm,
                                             acc_max=am, jerk=jk)
                    self._ack(cmd)
                    return
                if len(payload) < 1:
                    self._push(P.pack_frame(P.RSP_ERR, bytes([cmd, 0x01])))
                    return
                idx = payload[0]
                if idx >= self.n:
                    self._push(P.pack_frame(P.RSP_ERR, bytes([cmd, 0x02])))
                    return
                m = self._motion[idx]
                body = bytes([idx]) + struct.pack(
                    "<ffff", m["speed_limit"], m["vel_max"], m["acc_max"], m["jerk"])
                self._push(P.pack_frame(P.RSP_JOINT_MOTION, body))
                return
            if cmd in (P.CMD_GET_FF_VEC, P.CMD_SET_FF_VEC):
                item = payload[0] if payload else -1
                if item not in self._VEC_SUPPORTED:
                    self._push(P.pack_frame(P.RSP_ERR, bytes([cmd, 0x02])))
                    return
                with self._tx_lock:
                    self.tx_log.append((cmd, bytes(payload)))
                    self.tx_stamps.append(time.monotonic())
                if cmd == P.CMD_SET_FF_VEC:
                    if len(payload) < 1 + 4 * 7:
                        self._push(P.pack_frame(P.RSP_ERR, bytes([cmd, 0x01])))
                        return
                    self.ff_vec[item] = list(P.unpack_f32s(payload, 1, 7))
                    self._ack(cmd)
                    return
                vals = self.ff_vec.get(item, [0.0] * 7)
                vals = (list(vals) + [0.0] * 7)[:7]
                self._push(P.pack_frame(P.RSP_FF_VEC,
                                        bytes([P.RSP_FF_VEC, item]) + P.pack_f32s(vals)))
                return
            elif cmd in (P.CMD_GET_FF_SCALAR, P.CMD_SET_FF_SCALAR):
                item = payload[0] if payload else -1
                if item not in self._SCALAR_SUPPORTED:
                    self._push(P.pack_frame(P.RSP_ERR, bytes([cmd, 0x02])))
                    return
            super().write_frame(cmd, payload)

        def _push(self, frame: bytes) -> None:
            parsed = P.unpack_frame(frame)
            if parsed is None or parsed[0] != P.RSP_GRAVITY:
                super()._push(frame)
                return
            body = parsed[1]
            if len(body) != 1 + 4 * 7:
                super()._push(frame)
                return
            base = struct.unpack_from("<7f", body, 1)
            g = [self.ff_scalar.get((6, k), v)
                 for k, v in enumerate(self._DEFAULT_GRAVITY)]
            scaled = [
                base[i] * (g[0] * w[0] + g[1] * w[1] + g[2] * w[2]) / 9.81
                for i, w in enumerate(self._LEVER)
            ]
            super()._push(P.pack_frame(
                P.RSP_GRAVITY,
                bytes([P.RSP_GRAVITY]) + struct.pack("<7f", *scaled)))

    def factory(port: str) -> Any:
        tr = _StudioFakeTransport(port=port, timeout=0.2, fw="Litearm1.8.0-7J", n=7)
        # ⚠ 桩的 `activated` 默认是 True (它模拟的是一台出厂已授权的板子) —— 这里按需翻掉。
        tr.activated = bool(activated)
        return tr

    return factory


class _LatestWinsExecutor:
    """单线程、单槽位的"最新目标胜出"执行器 (接管 `movej`/`movej_sync` 专用)。

    为什么不用 `ThreadPoolExecutor(max_workers=2)`:

    * SDK 对正向运动本身是串行的 (`Arm._motion_serial`), 同时提交两条 `movej`
      只会让第二条在 SDK 锁上排队 —— 多开 worker 不会让运动更快, 只会把排队
      藏进执行器里, 而且在这段时间里看起来像"有两条运动在飞"。
    * 接管命令是**目标**语义: 新目标到了, 还在排队的那条已经没有执行价值。
      FIFO 队列会让第 3..N 条一直等下去 —— issue #281 里 8 条并发 span、最长
      50s 的延迟就是这样堆出来的。这里只保留**一条在跑 + 一条在等**, 新目标
      到达时把在等的那条直接判为 superseded, 让它的 RPC 立刻落地。

    新旧顺序由调用方在**准入临界区**里取的单调序号 (`seq`) 决定, 不是
    `submit()` 的到达顺序: 多条 supersede 命令可以同时过审, 准入与
    `submit()` 之间的线程调度可能把旧目标晚些才交进来 (PR #283 review)。
    没有 `seq` 的调用保持原语义 (谁后 submit 谁最新)。
    """

    def __init__(self, thread_name: str):
        self._thread_name = thread_name
        self._lock = threading.Lock()
        self._idle = threading.Condition(self._lock)
        self._pending: Optional[Tuple[Future, Callable[[], Any]]] = None
        self._running = False
        self._closed = False
        #: 已接受的最大序号; 比它更旧的提交直接判 superseded。
        self._latest_seq: Optional[int] = None

    @property
    def pending(self) -> bool:
        """是否有一条排队中的接管命令 (测试与诊断用)。"""
        with self._lock:
            return self._pending is not None

    def submit(self, fn: Callable[..., Any], *args: Any,
               seq: Optional[int] = None, **kwargs: Any) -> Future:
        """提交一条任务; 排队中的旧任务会被判为 superseded。

        `seq` 是准入锁内分配的单调序号: 比已接受的最大序号更旧的提交
        立刻判 superseded, 即使它比更新的目标更晚到达 `submit()`。
        """

        def job() -> Any:
            return fn(*args, **kwargs)

        fut: Future = Future()
        replaced: Optional[Future] = None
        closed = False
        stale = False
        with self._lock:
            if self._closed:
                closed = True
            elif (seq is not None and self._latest_seq is not None
                  and seq < self._latest_seq):
                stale = True
            else:
                if seq is not None:
                    self._latest_seq = seq
                if self._pending is not None:
                    replaced = self._pending[0]
                self._pending = (fut, job)
                if not self._running:
                    self._running = True
                    threading.Thread(target=self._work, name=self._thread_name,
                                     daemon=True).start()
        # 在锁外结算: `Future.set_exception` 会同步跑 done 回调, 回调里若再
        # 提交任务, 持锁结算会把自己锁死。
        if closed:
            fut.set_exception(RuntimeError("接管执行器已关闭"))
        elif stale:
            fut.set_exception(litearm.MotionSupersededError(
                "这条关节运动已被更新的目标接管"))
        elif replaced is not None and not replaced.done():
            replaced.set_exception(litearm.MotionSupersededError(
                "这条关节运动已被更新的目标接管"))
        return fut

    def _work(self) -> None:
        while True:
            with self._lock:
                if self._pending is None:
                    self._running = False
                    self._idle.notify_all()
                    return
                fut, job = self._pending
                self._pending = None
            if not fut.set_running_or_notify_cancel():
                continue
            try:
                value = job()
            except BaseException as exc:  # noqa: BLE001 - 原样交给等结果的线程
                if not fut.done():
                    fut.set_exception(exc)
            else:
                if not fut.done():
                    fut.set_result(value)

    def shutdown(self, wait: bool = True) -> None:
        """关闭; 排队中的任务判为 superseded, 在跑的那条按 `wait` 等完。"""
        pending: Optional[Future] = None
        with self._lock:
            self._closed = True
            if self._pending is not None:
                pending = self._pending[0]
                self._pending = None
            running = self._running
        # 在锁外结算, 理由同 `submit`。
        if pending is not None and not pending.done():
            pending.set_exception(litearm.MotionSupersededError(
                "守护进程正在关闭, 排队中的关节运动已取消"))
        if wait and running:
            with self._lock:
                self._idle.wait_for(lambda: not self._running)


class _ActiveReplay:
    """一次在途 `trajectory_replay` 的控制块。

    `cancel` 由 `trajectory_stop`/断开/收尾置位; `done` 在回放收尾 (含校验失败、
    异常、取消与正常结束) 的 `finally` 里置位 —— 两者都只是 `threading.Event`。
    进度字段由 `Session._lock` 保护 (进度回调与停止超时读它)。
    """

    __slots__ = ("cancel", "done", "sample_index", "sample_total", "elapsed_ms")

    def __init__(self, sample_total: int = 0) -> None:
        self.cancel = threading.Event()
        self.done = threading.Event()
        self.sample_index = 1
        self.sample_total = int(sample_total)
        self.elapsed_ms = 0


class _ActiveRecord:
    """一次在途 `trajectory_record` 的控制块。

    `cancel` 由 `trajectory_record_stop` / `zero_g_stop` / 失能 / 断开 / 收尾置位;
    `done` 在录制收尾的 `finally` 里置位。进度字段由 `Session._lock` 保护。
    """

    __slots__ = ("cancel", "done", "sample_count", "elapsed_ms")

    def __init__(self) -> None:
        self.cancel = threading.Event()
        self.done = threading.Event()
        self.sample_count = 0
        self.elapsed_ms = 0


class _ActiveJog:
    """一次在途 `joint_jog_start` 的控制块。`abort` 表示降能量/断链，不收尾保活。"""

    __slots__ = ("cancel", "abort", "done")

    def __init__(self) -> None:
        self.cancel = threading.Event()
        self.abort = threading.Event()
        self.done = threading.Event()


def _fault_reason_title(reason: int) -> str:
    """故障原因码的标题 —— 只用于日志正文; 拿不到 SDK 文案就退回原始码。"""
    try:
        return str(litearm.describe_fault(int(reason)).title)
    except Exception:  # noqa: BLE001 - 日志不该因文案缺失而失败
        return f"原因 {int(reason)}"


class Session:
    """单臂会话 —— 线程安全 (状态用一把 `RLock` 圈住)。"""

    def __init__(self, *, port: Optional[str] = None, fake: bool = False,
                 fake_activated: bool = True,
                 port_finder: Optional[Callable[[], Optional[str]]] = None,
                 port_lister: Optional[Callable[[], List[str]]] = None,
                 port_store: Optional[ports.LastPortStore] = None,
                 poll_period: float = POLL_PERIOD_S,
                 state_push_interval: float = STATE_PUSH_INTERVAL_S,
                 link_stale_after: float = LINK_STALE_AFTER_S,
                 reconnect: bool = True,
                 reconnect_period: float = RECONNECT_PERIOD_S,
                 reconnect_window: float = RECONNECT_WINDOW_S,
                 activation_url: str = activation.DEFAULT_ACTIVATION_URL,
                 sdk_version: str = litearm.__version__,
                 dfu_engine: Any = None) -> None:
        #: 构造时给的端口 —— 空 = 连接时用 `port_finder` (= SDK `find_cdc_port`) 自动发现。
        #: ⚠ `--port` 只是**覆盖**自动发现 (计划 2 节「设备发现」), 所以这里允许 None。
        self._port = port or None
        self._fake = bool(fake)
        #: `--fake` 下假设备是不是"已激活的那台"。False = 未激活 (界面能看到注册表单)。
        #: 只在 `--fake` 下有意义; 命令行那边会拒掉"给了它却没给 --fake"的组合。
        self._fake_activated = bool(fake_activated)
        self._port_finder = port_finder or find_cdc_port
        #: 界面上「端口」下拉的数据源 (`list_ports`)。注入是为了让测试不依赖本机真的
        #: 插着什么 —— 与 `port_finder` 同一个理由。
        self._port_lister = port_lister or ports.list_serial_ports
        #: 上次连上的串口 —— **只是提示**, 见 `_connect_candidates`。测试必须注入
        #: (或由 conftest 把 `LITEARM_STUDIO_ARM_CONFIG` 指到私有路径), 否则会读到
        #: 跑测试那台机器上真实的记录, 还会把假端口写进去。
        self._port_store = port_store if port_store is not None else ports.LastPortStore()
        #: 界面这一次显式选的口 (**一次性**: 用过即清, 见 `_connect_candidates`)。
        self._pending_port: Optional[str] = None
        self._poll_period = float(poll_period)
        self._state_push_interval = float(state_push_interval)
        #: 多久没有新状态帧即判链路已断 (见 `LINK_STALE_AFTER_S`)。
        self._link_stale_after = float(link_stale_after)
        #: 断线后是否自愈 (见 `_recover_link`), 以及自愈的节奏与窗口。
        self._reconnect = bool(reconnect)
        self._reconnect_period = float(reconnect_period)
        self._reconnect_window = float(reconnect_window)
        #: 激活服务地址 (见 `activation.py`)。空 = 未配置: 在线激活会当场说清, 而不是
        #: 转圈等超时。
        self._activation_url = (activation_url or "").strip()
        self.sdk_version = sdk_version

        self._lock = threading.RLock()
        #: 串口**打开**的互斥 —— 见 `_dial_and_claim`。`_dial` 是唯一会去"抢"端口的
        #: 动作, 而 SDK 在进程内按端口名记着持有者 (`transport._claim_port`): 自愈线程
        #: 与一次新的 `connect()` 同时 `_dial` 同一个名字时, 后到的那条会被拒成
        #: "端口已被本进程内另一个传输占用"(2026-11-19 的日志里真实发生过一次)。
        self._dial_lock = threading.Lock()
        self._arm: Optional[Arm] = None
        #: 已经从会话里摘下来、但还占着串口的旧链路。自愈/重连必须先把它关掉, 否则
        #: 同一个节点名重新枚举回来时会被进程内那张登记表挡住。它由 `_drain_retired`
        #: 在 `_dial_lock` 里收掉 —— 手工重连与自愈谁先到都不会与对方"抢开"。
        self._retired_arm: Optional[Arm] = None
        #: 实际连上的端口 —— **不是** `Arm.port`: SDK 的 `Arm` **没有**公开 `port`
        #: (端口在传输层对象上)。所以本会话自己记下这次连的是哪个口, 供 `conn` 帧
        #: 与 `/api/health` 显示。⚠ 上一版直接读 `arm.port`, 那会在**连接收尾**抛
        #: AttributeError, 而收尾跑在没人读取的 Future 上 ⇒ 静默失败。
        self._resolved_port: Optional[str] = None
        self._status = "disconnected"          # disconnected|connecting|connected|upgrading|error
        self._last_error: Optional[str] = None
        self._state: Any = None                # 最近一帧 RobotState
        self._state_dict: Optional[dict] = None
        #: 最近一次**看到**的使能位。断链会清掉 `_state_dict`, 但更新安装的安全
        #: 确认不能因此以为"臂没使能": 退出不会主动失能, 重启后会带着能量回来。
        self._last_arm_enabled = False
        #: 使能态的**同步提示**：enable/disable/estop 成功后立刻更新，状态帧只有在
        #: 比提示更新时才覆盖它 —— 让紧随其后的 flash/模型命令不被旧缓存帧误判。
        self._arm_enabled_hint: Optional[bool] = None
        self._arm_enabled_hint_at = 0.0
        self._state_stamp = 0.0
        #: 这一次连接**建立**的时刻 —— 与状态帧无关的兜底参照 (见 `_poll_once`):
        #: 连上之后一直收不到任何状态帧, 也要能判成断线。
        self._connected_at = 0.0
        self._last_emit_key: Any = None
        self._last_emit_at = 0.0
        #: 上一次落采样记录的时刻 (见 `SAMPLE_RECORD_INTERVAL_S`)。
        self._last_sample_at = 0.0
        self._zero_g_since: Optional[float] = None
        #: [1.12.3] 故障详情 0x51 的缓存与按需查询状态 (见 `_sync_fault_detail_locked`)。
        self._fault_detail: Any = None
        self._fault_bits = 0
        self._fault_query_inflight = False
        self._fault_gen = 0
        self._fault_seen: set = set()
        self._fault_latch_key: Tuple[int, bool] = (0, False)
        #: 运动在飞计数 (不是 bool: 同一瞬间可能既有在途、又有刚提交的)
        self._motion_count = 0
        #: 在途的轨迹回放控制块 (见 `trajectory_replay` / `trajectory_stop`)。
        self._active_replay: Optional[_ActiveReplay] = None
        #: 在途的轨迹录制控制块 (见 `trajectory_record` / `trajectory_record_stop`)。
        self._active_record: Optional[_ActiveRecord] = None
        #: 在途的关节点动控制块 (见 `joint_jog_start` / `joint_jog_stop`)。
        self._active_jog: Optional[_ActiveJog] = None
        #: 回放结束后的 joint-follow 保活线程 (见 `_start_follow_hold`): 同一模式
        #: 继续零速度 `joint_follow`, 直到下一条命令接管 (不切 MOVE_J 避免持位偏差)。
        self._follow_hold: Optional[trajectory_replay.FollowHold] = None
        #: 回放时钟/sleep 注入点 (单测用; `None` = 真实 `time.monotonic`/`time.sleep`)。
        self._trajectory_clock: Optional[Callable[[], float]] = None
        self._trajectory_sleep: Optional[Callable[[float], None]] = None
        #: 录制时钟/sleep 注入点 (单测用; `None` = 真实时钟)。
        self._record_clock: Optional[Callable[[], float]] = None
        self._record_sleep: Optional[Callable[[float], None]] = None
        #: `trajectory_stop` 等回放/录制结束的上限覆盖 (单测用; `None` = 常量 15s)。
        self._trajectory_stop_wait_s: Optional[float] = None
        #: 接管 `movej` 的单调序号 —— 在准入锁内分配, 传给 `_LatestWinsExecutor`
        #: 决定新旧, 不依赖锁外 `submit()` 的到达顺序 (PR #283 review); 也用来
        #: 判断一条超时的旧接管是否已被更新的目标取代（见 `execute` 的 finally）。
        self._motion_seq = 0
        #: 更新安装闸门 —— 由守护进程在构造后注入 (见 `set_command_gate`)。它在
        #: **命令准入的同一临界区**里被调用, 关掉"命令已通过服务层检查、但还没
        #: 计入在飞运动"的窗口: 安装一旦占位, 这条命令就不能再起飞。
        self._command_gate: Optional[Callable[[str], bool]] = None
        #: 超时后的"结果未知"状态 (见 `MOTION_UNKNOWN_MAX_S`)。
        self._motion_unknown = False
        self._motion_unknown_deadline = 0.0
        self._motion_unknown_prev_q: Optional[List[float]] = None
        #: 上一次采样的单调时刻 —— 静止阈值按 `0.1 rad/s × dt` 算 (见
        #: `_observe_motion_unknown_locked`)。
        self._motion_unknown_prev_t = 0.0
        self._motion_unknown_still = 0
        #: 当前这段"连续静止"从哪一拍开始 (单调时刻); 用于要求最短观察窗口。
        self._motion_unknown_still_since = 0.0
        #: 固件擦写停滞的让路截止时刻 (见 `FLASH_STALL_GRACE_S`); 0.0 = 没在让路。
        self._flash_grace_until = 0.0
        #: 断线自愈在途 (`_recover_link`) —— `disconnect()` 靠它把"取消了一次自愈"
        #: 也算成"停掉了东西", 与握手中的 `_connect_gen` 是同一个口径。
        self._recovering = False
        self._recover_thread: Optional[threading.Thread] = None
        #: **连接代次** —— 每次 `connect()` 递增, `disconnect()`/`close()` 也递增。
        #: 握手是异步的 (可能几秒), 而 `disconnect()` 只能看到「这一刻有没有 arm」;
        #: `_open` 在收尾时比对代次, 对不上就丢弃这次连接。没有它, 用户在握手期间按
        #: 「断开」会被握手完成后的 `_open` 覆盖成 `connected` (上一版的真 bug)。
        self._connect_gen = 0

        #: 烧录引擎。`--fake` 下自动换成同形的假件（升级流程因此**没有硬件也能走通**,
        #: 界面与相位顺序都能验）；测试可以显式注入。生产走 `dfu.engine`。
        self._dfu_engine = dfu_engine or (dfu.fake.FakeEngine() if self._fake
                                          else dfu.engine)
        #: 升级在途。**它是一条安全闸**: 见 `_note_link_lost` 与 `execute`。
        self._upgrading = False
        #: 升级命令已通过准入、但还在校验/枚举 USB (`_begin_upgrade` 的前半段)。
        #: 这段窗口里 `_upgrading` 还没置位, 但重启同样会打断 DFU —— 所以
        #: `firmware_running()` 把它也算成"在跑", 安装闸门因此看得到。
        self._upgrade_pending = False
        #: 升级线程 —— 收尾时要知道它还在不在。
        self._upgrade_thread: Optional[threading.Thread] = None
        #: 设备所有权 (issue #334) —— 由守护进程注入 (`set_ownership`)。升级要把设备
        #: 从手动控制交给 bootloader、再交回来, 这两笔租约变更在这里落。
        self._ownership: Optional[ownership.DeviceRegistry] = None
        self._upgrade_device: Optional[ownership.Device] = None
        self._upgrade_lease: Optional[ownership.Lease] = None
        #: 最近一次连上时读到/记下的机械臂 USB 序列号 —— 跨端口重枚举稳定的身份。
        self._arm_serial: Optional[str] = None
        #: 最近一次断开时丢给执行器的 `arm.close()` Future (`wait_link_closed` 等它)。
        self._last_close: Optional[Any] = None
        #: 当前(或最近一次)升级的标识与相位快照, 供 `firmware_status` 恢复界面。
        self._upgrade_job: Optional[str] = None
        self._upgrade_progress: Optional[dict] = None
        self._upgrade_result: Optional[dict] = None
        #: 取消请求 —— 每个 job 一个新 Event。
        self._upgrade_cancel = threading.Event()
        #: 已校验镜像 (token → (blob, summary)), 按上传顺序淘汰。
        self._images: Dict[str, Tuple[bytes, "dfu.ImageSummary"]] = {}
        self._image_order: List[str] = []
        #: 当前 DFU 设备会话 (`DfuDevice` 包装) —— 从"等枚举到"一直用到"复位"。
        #: ⚠ 必须**同一个包装对象**贯穿: 引擎的 `leave()` 与 `flash()` 是同一会话上
        #:   的两步, 中途重建包装会把已释放的 libusb 资源再交回去。
        self._dfu_session: Any = None

        self._listeners: List[Callable[[dict], None]] = []
        #: **所有** SDK 调用都在这条单线程上跑 ⇒ 天然串行 (计划 2 节原则 3)。
        #: `thread_name_prefix` 便于排障时一眼看出是谁。
        self._executor = ThreadPoolExecutor(max_workers=1,
                                            thread_name_prefix="litearm-cmd")
        #: 只读查询 (目前只有 `get_tcp`) 的专用单线程通道 —— 与运动命令**并行**。
        #:
        #: ⚠ 为什么需要它: `get_tcp` 曾和 `movej/movel/home` 共用 `_executor`, 而后者
        #:   默认阻塞到机械臂停稳 (最长 `move_timeout=15s`)。于是运动期间位姿轮询全部
        #:   排在它后面, UI 上的 X/Y/Z 数字冻结 —— 恰恰是最需要位姿反馈的时候。
        #:   SDK 的读线程/应答队列本来就支持并发读 (不同帧 id 各走各的队列;
        #:   `_wait_settled` 的注释也明确承认并发 `get_tcp`), 所以单线程串行是 daemon
        #:   自己加的、可以去掉的限制。
        #: ⚠ 仍然单线程: 两条**同一条** `get_tcp` 并发时线上没有请求 id, 无法配对;
        #:   这个通道必须继续把同类读请求串起来。
        self._read_executor = ThreadPoolExecutor(max_workers=1,
                                                 thread_name_prefix="litearm-read")
        #: 只读参数快照专用单线程 —— 与运动并行, 且不挤占 10Hz `get_tcp` 通道。
        self._readback_executor = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="litearm-readback")
        #: 参数/模型读写的互斥闸 (见 PARAM_MODEL_COMMANDS)。
        self._param_gate = threading.Lock()
        #: 0x51 故障详情按需查询专用单线程 —— 只在 joint_fault 位图变化时查一次;
        #: 不占 `_executor` (长命令), 也不排在 10Hz `get_tcp` 只读通道后面。
        self._fault_executor = ThreadPoolExecutor(max_workers=1,
                                                  thread_name_prefix="litearm-fault")
        #: `get_tcp` 与 `move_l` 的互斥闸 —— SDK 的**同名命令并发无法配对**
        #: (线上没有请求 id, `_raw_write` 会在写之前清掉对方的应答队列)。
        #: `move_l(wait=True)` 在收尾时自己也会调一次 `get_tcp` (`_tcp_reached`),
        #: 所以只读通道不能和它同时读。把它套在整条 `move_l` 外面: 笛卡尔运动期间
        #: 位姿轮询会等到停稳才返回 (UI 侧会按超时标「已过期」), 而 `movej`/`home`
        #: 不碰 `get_tcp`, 所以关节运动/零重力拖拽期间位姿仍按 10Hz 更新。
        self._tcp_gate = threading.Lock()
        #: 受控接管命令 (`stop_jog`) 专用 —— 与在途运动并行, 但不占安全通道。
        #: ⚠ 不能放进 `_safety_executor`: 松手后马上按 STOP 时, 急停不许排在
        #: 一条几百毫秒的停止 movej 后面 (「永远可达」优先于「松手即停」)。
        self._takeover_executor = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="litearm-takeover")
        #: 受控接管的 `movej`/`movej_sync` 专用 —— 它与在途运动**必须并行**, 所以
        #: 不能挤在 `_executor` 的单线程里。但它与别的**接管**命令之间只保留一条
        #: 在跑、一条在等: 新目标到达时把排队的那条判为 superseded (见 issue #281)。
        #: 旧实现用 2 条 worker 的 FIFO 队列, 连发几条就会堆出 50s 的延迟,
        #: 而排队中的命令其实一条都不会被执行价值 —— 后一条已经把它取代了。
        self._supersede_executor = _LatestWinsExecutor("litearm-supersede")
        #: 降能量方向的安全命令专用 (见 `ENERGY_DOWN_COMMANDS`) —— 单线程保证两条急停
        #: 之间仍串行, 但它**不排队等运动**: 这是「永远可达」的实现点。
        self._safety_executor = ThreadPoolExecutor(max_workers=1,
                                                   thread_name_prefix="litearm-safety")
        #: 轨迹录制专用单线程 —— 录制是长阻塞命令, 不能占住 `_executor`
        #: (否则 `zero_g_stop` / 失能等普通命令会排在它后面)。
        self._record_executor = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="litearm-record")
        #: 关节标零作业 (issue #273) —— 引擎在 litearm_auto_zero 库。
        self._zeroing = zeroing.ZeroingManager(self)
        self._stop = threading.Event()
        self._poll_thread: Optional[threading.Thread] = None
        #: 状态轮询线程**自己的**停止信号 —— 与 `_stop` (整个会话收尾) 分开。
        #: ⚠ 上一版 `_stop_polling()` 只清引用再 `join(1.0)`, 而轮询循环判的是 `_stop`
        #: ⇒ 它**永不退出**: `disconnect()` 每次白等满 1s, 每次重连再多留一条 50Hz 空转
        #: 线程。断线自愈要反复"停轮询 → 重连 → 再起轮询", 这条泄漏必须先收掉。
        self._poll_stop = threading.Event()

    # ------------------------------------------------------------------ 监听器
    def add_listener(self, cb: Callable[[dict], None]) -> None:
        """注册事件监听 (`hello` 之外的 `conn` / `state` 事件都走这里)。

        监听器在**推送线程**上被调用 ⇒ 必须是快返回的 (server.py 那边只是
        `queue.put_nowait`)。任何监听器抛出的异常都被吞掉并记日志 —— 一个断掉的
        客户端不许把状态轮询线程带走。
        """
        with self._lock:
            self._listeners.append(cb)

    def remove_listener(self, cb: Callable[[dict], None]) -> None:
        with self._lock:
            try:
                self._listeners.remove(cb)
            except ValueError:
                pass

    def _broadcast(self, event: dict) -> None:
        with self._lock:
            listeners = list(self._listeners)
        for cb in listeners:
            try:
                cb(event)
            except Exception:  # noqa: BLE001 - 监听器故障不许影响会话
                log.warning("状态监听器抛出异常 (已忽略)", exc_info=True)

    # ------------------------------------------------------------------ 对外查询
    @property
    def fake(self) -> bool:
        return self._fake

    @property
    def fixed_port(self) -> Optional[str]:
        """`--port` fixed at construction; None means auto selection."""
        return self._port

    def enumerated_ports(self) -> List[str]:
        """Serial ports `list_ports` reports; empty when enumeration fails."""
        try:
            return list(self._port_lister())
        except Exception:  # noqa: BLE001 - fallback for auto selection only
            log.warning("枚举串口失败", exc_info=True)
            return []

    @property
    def connected(self) -> bool:
        with self._lock:
            return self._arm is not None and self._status == "connected"

    def set_command_gate(self, gate: Optional[Callable[[str], bool]]) -> None:
        """注入"这条命令现在能不能执行"的额外准入 (更新安装用)。

        与 `update_applying()` 的服务层检查互补: 服务层的 check-then-act 之间
        有一条已经放行、还在 `to_thread` 里排队的命令; 这个闸门在真正提交的临界区
        里再看一次, 于是"安装占位"与"运动起飞"不可能同时成立。
        """
        with self._lock:
            self._command_gate = gate

    def motion_in_flight(self) -> bool:
        """「运动在飞」这个布尔量 —— 计划 2 节原则 3 要求对外暴露。"""
        with self._lock:
            moving = self._motion_in_flight_locked()
        # 标零会持续驱动关节；更新安装等安全闸门同样必须把它看作在途运动。
        return moving or self._zeroing.busy()

    # ------------------------------------------------------------------ 关节标零
    def zeroing_status(self) -> dict:
        """Current/last zeroing snapshot (``zero_state`` frame + ``zero_state`` cmd)."""
        return self._zeroing.status()

    def zeroing_arm(self) -> Optional[Arm]:
        """The connected Arm handed to the zeroing library; ``None`` if disconnected."""
        with self._lock:
            if self._arm is None or self._status != "connected":
                return None
            return self._arm

    def note_zeroing_write(self, seconds: float = 8.0) -> None:
        """Allow a paused state stream while firmware executes CMD_MOTOR_ZERO 0x0C.

        The delayed ACK (motor 0xFE + 0xAA flash write) takes ~2-2.5 s; the
        firmware may briefly stop the passive state stream during reset. Without
        this window the 2 s link-stale check would tear the link down mid-write.
        """
        with self._lock:
            self._flash_grace_until = max(
                self._flash_grace_until, time.monotonic() + float(seconds))

    def zeroing_precheck(self) -> Optional[Tuple[str, str]]:
        """Return ``(reason, detail)`` when zeroing may not start right now."""
        with self._lock:
            arm = self._arm
            if arm is None or self._status != "connected":
                return ("not_connected", "arm is not connected")
            if self._fake:
                return ("sim", "fake transport cannot reach hard stops")
            if (self._motion_in_flight_locked()
                    or self._active_replay is not None
                    or self._active_record is not None):
                return ("arm_busy", "arm is moving or a trajectory job is active")
            if self._zero_g_active_locked():
                return ("zero_gravity", "zero gravity is active")
            n = int(getattr(arm, "n", 0) or 0)
            if n != 7:
                return ("unsupported_arm", f"expected 7 joints, got {n}")
        return None

    def arm_enabled(self) -> bool:
        """最近一帧状态里的使能位; 断链后保留最后一次**看到**的值。

        更新安装用它决定是否需要操作员确认: 退出只释放串口, **不会**主动失能,
        所以已使能的臂会在重启后仍然带着能量。链路已经断了的时候返回最后已知值,
        而不是 False —— 保守地把"可能还带着能量"当作需要确认。
        """
        with self._lock:
            if self._state_dict is not None:
                return bool(self._state_dict.get("enabled"))
            return bool(self._last_arm_enabled)

    def firmware_running(self) -> bool:
        """升级线程是否在跑 (含"已通过准入、还在校验/枚举"的窗口)。

        **不**走 `dfu_status()`: 那会枚举 USB, 不能拿来做每秒轮询的状态查询。
        """
        with self._lock:
            return bool(self._upgrading or self._upgrade_pending)

    def _motion_in_flight_locked(self) -> bool:
        """**调用方须持 `self._lock`**。超时后的结果未知也算在飞 (见 `MOTION_UNKNOWN_MAX_S`)。"""
        return self._motion_count > 0 or self._motion_unknown

    def _mark_motion_unknown_locked(self) -> None:
        """运动命令超时/结局未知 —— 臂可能还在走, 先按"在飞"对待, 等静止观察或窗口耗尽。

        **调用方须持 `self._lock`**。强制下一拍推一条状态 (状态串可能从 ready 变
        moving, 或反之), 否则页面要等下一个内容变化才看见。
        """
        self._motion_unknown = True
        now = time.monotonic()
        self._motion_unknown_deadline = now + MOTION_UNKNOWN_MAX_S
        q = getattr(self._state, "q", None) if self._state is not None else None
        self._motion_unknown_prev_q = list(q) if q else None
        self._motion_unknown_prev_t = now
        self._motion_unknown_still = 0
        self._motion_unknown_still_since = 0.0
        self._last_emit_key = None

    def _observe_motion_unknown_locked(self, state: Any, now: float) -> bool:
        """观察结局未知后的静止窗口; 真的停了 (或窗口耗尽) 就清掉 unknown。

        **调用方须持 `self._lock`**。三条判据 (缺一不可):

        * `cart_busy` 为真 ⇒ 固件说笛卡尔规划/播放仍在进行, 无论 q 变化多慢都
          不许清 (慢速段每拍位移可能很小);
        * 相邻两次采样的逐轴位置差 < `0.10 rad/s × dt + 容差` (dt 是实际采样
          间隔, 不是固定帧周期);
        * 连续静止至少 `MOTION_UNKNOWN_SETTLE_FRAMES` 拍且持续
          `MOTION_UNKNOWN_MIN_STILL_S`。

        窗口耗尽时: 新鲜状态帧仍报 `cart_busy` ⇒ **不清** (臂还在动, 清了就等于
        放行下一条运动); 对关节运动 (`cart_busy=False`) 同样要求 q 已经静止 ——
        低速 `movej`/`movej_sync` 可能超过窗口仍在走, 此时保持 unknown 并继续
        跟踪 prev_q, 等它真的停下再清。只有状态缺失/链路已断 (`state is None`)
        才在截止边界兜底清掉 (链路断开的常规清理走 `_note_link_lost`)。
        """
        if not self._motion_unknown:
            return False
        cart_busy = (bool(getattr(state, "cart_busy", False))
                     if state is not None else False)
        q_raw = getattr(state, "q", None) if state is not None else None
        q = [float(v) for v in q_raw] if q_raw else []
        if now >= self._motion_unknown_deadline:
            if state is None:
                self._clear_motion_unknown_locked()
                return True
            if cart_busy:
                return False
            if not q:
                # 有状态帧却读不到关节角: 无法证明静止, 保持 unknown。
                return False
            prev = self._motion_unknown_prev_q
            prev_t = self._motion_unknown_prev_t
            if prev is None or len(prev) != len(q) or prev_t <= 0.0:
                # 第一帧无法比较: 记下来, 下一拍再判。
                self._motion_unknown_prev_q = q
                self._motion_unknown_prev_t = now
                return False
            dt = max(0.0, now - prev_t)
            step = MOTION_UNKNOWN_SPEED_RAD_S * dt + MOTION_UNKNOWN_STEP_TOL_RAD
            if max(abs(a - b) for a, b in zip(q, prev)) >= step:
                # 臂仍在走 (低速关节运动可超过窗口): 保持 unknown, 更新 prev_q
                # 以便停稳后的下一拍能判出静止。
                self._motion_unknown_prev_q = q
                self._motion_unknown_prev_t = now
                self._motion_unknown_still = 0
                self._motion_unknown_still_since = 0.0
                return False
            self._clear_motion_unknown_locked()
            return True
        if cart_busy:
            # 规划/播放仍在进行: 就算 q 几乎不动也不能算停稳。
            self._motion_unknown_still = 0
            self._motion_unknown_still_since = 0.0
            if q:
                self._motion_unknown_prev_q = q
            self._motion_unknown_prev_t = now
            return False
        if not q:
            # 没有可比较的帧: 无法证明静止, 保持 unknown。
            return False
        prev = self._motion_unknown_prev_q
        prev_t = self._motion_unknown_prev_t
        if prev is None or len(prev) != len(q) or prev_t <= 0.0:
            self._motion_unknown_prev_q = q
            self._motion_unknown_prev_t = now
            self._motion_unknown_still = 0
            self._motion_unknown_still_since = 0.0
            return False
        dt = max(0.0, now - prev_t)
        step = MOTION_UNKNOWN_SPEED_RAD_S * dt + MOTION_UNKNOWN_STEP_TOL_RAD
        if max(abs(a - b) for a, b in zip(q, prev)) < step:
            if self._motion_unknown_still == 0:
                self._motion_unknown_still_since = prev_t
            self._motion_unknown_still += 1
        else:
            self._motion_unknown_still = 0
            self._motion_unknown_still_since = 0.0
        self._motion_unknown_prev_q = q
        self._motion_unknown_prev_t = now
        if (self._motion_unknown_still >= MOTION_UNKNOWN_SETTLE_FRAMES
                and (now - self._motion_unknown_still_since)
                >= MOTION_UNKNOWN_MIN_STILL_S - 1e-9):
            self._clear_motion_unknown_locked()
            return True
        return False

    def _clear_motion_unknown_locked(self) -> None:
        """**调用方须持 `self._lock`**。"""
        self._motion_unknown = False
        self._motion_unknown_deadline = 0.0
        self._motion_unknown_prev_q = None
        self._motion_unknown_prev_t = 0.0
        self._motion_unknown_still = 0
        self._motion_unknown_still_since = 0.0
        self._last_emit_key = None

    def arm_info(self) -> dict:
        """`conn` 帧 / `/api/health` 的公共部分 (计划 3.1)。"""
        with self._lock:
            arm = self._arm
            return {
                "status": self._status,
                # ⚠ 取自**本会话记下的实际端口**: SDK 的 `Arm` 没有公开 `port`
                # (端口在传输层), 上一版这里的 `getattr(arm, "port", None)` 恒为
                # None ⇒ 自动发现时前端永远看不到端口名。
                "port": self._resolved_port,
                "firmware": getattr(arm, "firmware", "") or "",
                "n": int(getattr(arm, "n", 0) or 0),
                "cart": bool(getattr(arm, "_cart_supported", False)),
                # ⚠ 与 `cart` **配对**使用，缺了它前端只能猜。`cart` 为假有两种成因，
                # SDK 特意把它们分开记 (`cart.py:881` —— 探测那三帧全无应答时置
                # `_cart_probe_silent`)，并在 `_require_cart_support` 的报错里分两支
                # 措辞，因为**下一步动作不同**：一个是查链路，一个是刷固件。
                # 只传 `cart` 就把"没问出来"说成了"固件没编"。
                "cartProbeSilent": bool(getattr(arm, "_cart_probe_silent", False)),
                "error": self._last_error,
            }

    def state(self) -> Optional[dict]:
        """最近一帧归一化状态 (`state` 帧的 `state` 字段); 还没有帧时 `None`。"""
        with self._lock:
            return None if self._state_dict is None else dict(self._state_dict)

    # ------------------------------------------------------------------ 连接/断开
    def connect(self, port: Optional[str] = None, *,
                trace: Optional[str] = None) -> bool:
        """连接 (幂等) —— 已连接时**是 no-op**, 返回 `True`。

        `port` = **这一次**要连的口 (顶栏下拉里选的那个), 覆盖自动发现与 `--port`。
        只在本次尝试里有效: 用完即清, 下一次不带口的 `connect` 又回到"上次连上的口 →
        自动发现"那条软路径 (见 `_connect_candidates`)。

        ⚠ 显式指定的口**不做退让**: 指定错了就是响亮失败 (`error` 态 + 原因), 不会偷偷
        换成发现到的另一个设备 —— 那会让"我明明指了这个口"变成谎话。界面上"我以为连的
        是这台、其实连的是那台"是这里最坏的失败形状。

        真在跑时: 状态先落 `connecting` 并推一条 `conn`, 再在命令执行器上建会话
        (握手可能几秒), 成功后定关节数、起状态轮询线程、推 `connected`。

        失败**不抛栈**: 会话落到 `error` 并推一条带 `error` 文案的 `conn`, 返回 `False`
        (前端要看到的是"为什么没连上", 不是进程崩)。

        ⚠ 握手期间收到 `disconnect()`/`close()` 时, 这次连接由 `_connect_gen` 作废:
        收尾的 `_open` 会把已建好的 arm 关掉并静默退出, **不会**把状态改回 `connected`。

        ⚠ 已经连着时再指一个**不同**的口会被拒 (`PortChangeWhileConnectedError`), 而不是
        静默忽略: 上一版返回 `True` 却把 `port` 丢掉, 于是"我选了 ACM0"与"链路还在 ACM1"
        同时成立。换口是操作员的决定 —— 先 `disconnect()`, 会话不自己挪链路。
        `port` 为空或正是当前口时仍是幂等 no-op (`main.tsx` 每次页面加载自动发的那条无参
        `connect` 走的就是这条)。

        `trace` 是发起这次连接的浏览器连接标识 (见 `obs.trace`): 有它, 页面上
        "点连接 → 握手 → 成功/失败"这几条记录会归到同一次操作下。可选, 因为
        `Session` 也能在没有服务端的情况下被单测直接驱动。
        """
        requested = (port or "").strip() or None
        with self._lock:
            if self._arm is not None and self._status == "connected":
                # 已经连着: 只有"没指口"或"指的就是当前口"是 no-op。指了别的口必须响亮
                # 失败 —— 见 `PortChangeWhileConnectedError` 的类文档。
                if requested is not None and requested != self._resolved_port:
                    raise PortChangeWhileConnectedError(
                        self._resolved_port or "", requested)
                return True
            if self._status == "connecting":
                return False
            self._pending_port = requested
            self._status = "connecting"
            self._last_error = None
            # 代次在这里落章: `_open`/`_recover_link` 收尾时比对, 对不上说明这次连接
            # (或这次自愈) 已被断开/关闭作废。
            self._connect_gen += 1
            gen = self._connect_gen
        obs.info(obs.CONNECT_STARTED, body="开始连接机械臂",
                 fields={"target": self._port or "auto", "fake": self._fake},
                 trace_id=trace)
        self._broadcast({"t": "conn", **self.arm_info()})

        def _open(gen: int) -> None:
            try:
                targets = self._connect_candidates()
            except Exception as e:  # noqa: BLE001 - 连接失败是**预期结局**之一
                self._connect_failed(e, None, gen)
                return
            last: Optional[BaseException] = None
            for target in targets:
                # 试下一个之前先看看这次连接还算不算数: 用户可能刚按了「断开」, 那就不该
                # 再握着下一个候选口往下试 (`_commit_link` 也会挡, 但这里挡住省一次握手)。
                with self._lock:
                    if self._connect_gen != gen or self._stop.is_set():
                        log.info("连接已被断开/关闭, 放弃剩余的候选口: %s", targets)
                        return
                try:
                    claimed = self._dial_and_claim(target, gen, trace)
                except Exception as e:  # noqa: BLE001 - 见上
                    last = e
                    log.info("连接 %s 失败: %s: %s", target, type(e).__name__, e)
                    continue
                if claimed is None:
                    log.info("连接已被断开/关闭, 放弃剩余的候选口: %s", targets)
                    return
                return
            if last is None:
                last = litearm.TransportError(
                    "未发现 STM32 CDC 设备 (VID:PID 1d50:606f); 请插好设备或用 --port 指定")
            # ⚠ 记录排在 `_connect_failed` **之后**: 那条路才把会话落进 `error` 态, 而
            # "试过哪些口、最后为什么没成"是这次连接的**结局**, 不是某一跳的插曲。
            # 顺序反了还会在状态位与日志之间留一个窗口 —— 观察到"已经试过了"的那一刻
            # 会话却还在 `connecting`, 于是紧接着的第二次 `connect` 被判成"正在连接中"
            # 而返回 False (真机不会, 但那是靠时序侥幸)。
            self._connect_failed(last, None, gen, targets)

        # ⚠ 在 trace 上下文**之内**提交: 执行器线程继承提交那一刻的 contextvars,
        # 于是 `_open`/`_commit_link` 里的记录自动带上同一个 trace_id。
        with obs.trace(trace):
            self._executor.submit(_open, gen)
        return True

    def _connect_candidates(self) -> List[str]:
        """这次 `connect()` 按顺序试哪些口 —— **自动发现 / `--port` / 界面选口 / 上次
        连上的口** 四者的唯一判据点。

        三层, 语义刻意不同:

        * `--fake` ⇒ 占位口 (真机端口在假传输上没有意义);
        * **显式指定** (`--port`, 或界面这一次选的口) ⇒ **只有它**: 指定错了就该响亮
          失败, 不许偷偷换成自动发现到的另一个设备 —— 那会让"我明明指了这个口"变成
          谎话。这条纪律由 `test_session.test_connect_without_device_...` 与
          `test_ports.*` 钉住。
        * 其余 ⇒ **上次连上的口** (软提示, 可能已经被重新枚举成别的节点名) →
          自动发现。与自愈那条 (`_recover_candidates`) 同一口径: 它的职责是"把这台臂
          找回来", 所以允许退回发现。

        ⚠ 界面选的口**一次性**: 读走就清。留着的话, 之后客户端自动发的无参 `connect`
          会被一次早就过期的选择锁死 (哪怕那个口已经消失), 而那正是"上次连上的口"这条
          软路径要解决的问题。
        """
        with self._lock:
            chosen, self._pending_port = self._pending_port, None
            fixed = self._port
        if self._fake:
            # ⚠ 注入工厂时**必须**同时给占位端口: SDK 的 `find_cdc_port()`
            # 空值检查排在注入点**之前** (见 `Arm.__init__` 的说明), 没有端口会
            # 在走到工厂之前就抛 TransportError。
            return [chosen or fixed or "fake"]
        if chosen or fixed:
            return [chosen or fixed]
        out: List[str] = []
        for cand in (self._port_store.last_port(), self._port_finder()):
            if cand and cand not in out:
                out.append(cand)
        return out

    def _dial(self, target: str) -> Arm:
        """按端口建一条链路 —— `connect()` 与断线自愈**共用**的唯一构造点。"""
        factory = (build_fake_transport_factory(activated=self._fake_activated)
                   if self._fake else None)
        return Arm(port=target, transport_factory=factory).connect()

    def _drain_retired(self) -> None:
        """关掉"已不属于会话、但还占着串口"的旧链路 —— 调用者必须持有 `_dial_lock`。"""
        with self._lock:
            arm, self._retired_arm = self._retired_arm, None
        if arm is not None:
            self._close_arm(arm)

    def _drain_retired_serialized(self) -> None:
        with self._dial_lock:
            self._drain_retired()

    def _dial_and_claim(self, target: str, gen: int,
                        trace: Optional[str] = None) -> Optional[Arm]:
        """打开并认领一条链路 —— 从 `_dial` 到所有权落定**唯一**的入口。

        ⚠ **必须整体处在 `_dial_lock` 里**: `connect()` 的 `_open`、断线自愈的
        `_recover_link` 与升级后的重连会并发走到这里, 而 SDK 的 `_claim_port` 按端口名
        拒绝第二个活着的传输。不串行化的话, 一次正常的手工重连 (例如页面加载时前端
        自动发的 `connect()`, 见 `src/main.tsx`) 撞上自愈线程正在 `_dial`, 就会变成
        操作员可见的"端口已被本进程内另一个传输占用" —— 2026-11-19 13:10:58 的日志里
        正是这一条。锁要一直持有到 arm 被会话认领或关掉 (那一步才释放登记), 只锁
        `_dial` 本身不够: 先打开的那条会以"还没登记给会话"的身份继续占着口。

        ⚠ 顺手先收掉 `_retired_arm`: 死链路还占着端口时, 这次打开同样会被登记表挡住。

        返回: 认领成功的 `Arm`; `None` = 这次尝试已被 `disconnect()`/`close()` 作废
        (或认领收尾失败, 此时 `_commit_link` 已经把 arm 关掉并落好状态)。
        `_dial` 的异常**照原样抛给调用方** —— "设备还没回来"是预期结局, 由调用方决定
        继续试下一个候选口还是记一次失败。
        """
        with self._dial_lock:
            self._drain_retired()
            with self._lock:
                if self._connect_gen != gen or self._stop.is_set():
                    return None
            arm = self._dial(target)
            return arm if self._commit_link(arm, target, gen, trace) else None

    def set_ownership(self, registry: Optional["ownership.DeviceRegistry"]) -> None:
        """注入设备注册表 (`Daemon` 构造时调用)。`None` = 不参与所有权 (单测)。"""
        self._ownership = registry

    def connect_target(self, port: Optional[str] = None) -> Optional[str]:
        """这次 `connect` 会先试哪个口 —— 只读, 不消耗界面选的口, 不做发现副作用。

        设备身份要在**连上之前**定下来 (申请租约按序列号), 而 `_connect_candidates`
        会消费 `_pending_port`; 所以把第一候选的解析单独放在这里, 顺序与它一致。
        """
        chosen = (port or "").strip() or None
        with self._lock:
            fixed = self._port
        if self._fake:
            return chosen or fixed or "fake"
        if chosen or fixed:
            return chosen or fixed
        hint = self._port_store.last_port()
        if hint:
            return hint
        try:
            return self._port_finder()
        except Exception:  # noqa: BLE001 - 发现失败交给真正的 connect 报错
            return None

    def _arm_identity(self, port: Optional[str]) -> "ownership.Device":
        """`(序列号, 端口)` → 稳定的设备身份; 假会话固定是 `arm:fake`。"""
        serial = "fake" if self._fake else ports.serial_for_port(port or "")
        return ownership.arm_device(serial, port)

    def current_arm_device(self) -> Optional["ownership.Device"]:
        """当前实际连着的那台机械臂的身份 (序列号 + 端口); 未连接返回 `None`。"""
        with self._lock:
            if self._arm is None:
                return None
            port = self._resolved_port
            serial = self._arm_serial
        if self._fake:
            return ownership.arm_device(serial or "fake", port or "fake")
        return ownership.arm_device(serial, port)

    def wait_link_closed(self, timeout_s: float = 3.0) -> bool:
        """等最近一次 `disconnect()` 的串口关闭真正完成, 返回是否等到。

        `disconnect()` 把 `arm.close()` 丢给执行器就返回; 交棒时下一个持有者紧接着
        要打开同一个口, 不等这一下会撞在「fd 还没关、flock 还握着」的窗口上
        (见 `ownership.ManualOwner.release_arm`)。超时不抛 —— 尽力而为的收尾。
        """
        with self._lock:
            future = self._last_close
        if future is None:
            return True
        try:
            future.result(timeout=timeout_s)
            return True
        except Exception:  # noqa: BLE001 - 超时/关链路自身出错: 如实回 False
            log.warning("等串口关闭超时 (%.1fs)", timeout_s, exc_info=True)
            return False

    def abort_upgrade_and_disconnect(self, timeout_s: float = 10.0) -> None:
        """交棒时中止升级并断开 —— 先取消, 等升级线程收尾, 再关链路。"""
        try:
            self._cancel_upgrade()
        except Exception:  # noqa: BLE001 - 取消失败仍继续尝试断开
            log.warning("交棒时取消固件升级失败", exc_info=True)
        with self._lock:
            thread = self._upgrade_thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout_s)
            if thread.is_alive():
                raise RuntimeError("固件升级仍在进行, 无法把设备交给下一个持有者")
        self.disconnect()
        if not self.wait_link_closed(ownership.CLOSE_TIMEOUT_S):
            raise RuntimeError(
                f"交棒失败: 升级会话未在 {ownership.CLOSE_TIMEOUT_S:.0f}s 内关闭串口")

    def _claim_upgrade_lease(self) -> None:
        """升级接管设备时申请 `upgrade` 租约 (既有安全路径已完成失能/进 DFU)。"""
        registry = self._ownership
        device = self._upgrade_device
        if registry is None or device is None:
            return
        try:
            self._upgrade_lease = registry.claim(
                ownership.UPGRADE, ownership.EXCLUSIVE, [device], takeover=True)
        except Exception:  # noqa: BLE001 - 升级流程已经开跑; 租约失败只记录
            log.warning("固件升级申请设备租约失败 (继续升级)", exc_info=True)
            self._upgrade_lease = None

    def _finish_upgrade_lease(self, result: Any) -> None:
        """升级结束: 释放 upgrade 租约; 链路回来则交还手动控制。"""
        registry = self._ownership
        with self._lock:
            lease, self._upgrade_lease = self._upgrade_lease, None
        if registry is None:
            return
        with self._lock:
            connected = self._arm is not None
            port = self._resolved_port
            serial = self._arm_serial
        if lease is not None:
            abnormal = None
            if not bool(getattr(result, "ok", False)) and not connected:
                abnormal = ("upgrade_failed",
                            getattr(result, "message", "") or "固件升级失败, 设备状态未知")
            registry.release(lease, abnormal=abnormal)
        if connected:
            current = (ownership.arm_device(serial or "fake", port or "fake")
                       if self._fake else ownership.arm_device(serial, port))
            try:
                registry.claim(ownership.MANUAL, ownership.EXCLUSIVE, [current])
            except Exception:  # noqa: BLE001 - 交还不能盖住升级结果
                log.warning("固件升级结束后把设备交还手动控制失败", exc_info=True)

    def _commit_link(self, arm: Arm, target: str, gen: int,
                     trace: Optional[str] = None) -> bool:
        """把一条新建好的链路装进会话 —— 代次/收尾守卫不过就**丢弃它**。

        唯一调用者是 `_dial_and_claim` (`connect()` 的 `_open`、断线自愈的
        `_recover_link` 与升级后的重连都经它过来): 差别只在怎么把 `arm` 建起来 (以及
        失败后怎么写状态), 而"该不该认领它"必须只有一份判据。

        ⚠ **收尾这一段也在自己的 try 里**: `_open` 跑在**没人读取的 Future** 上, 抛出去
        就是静默失败。实测过一次 `AttributeError` (SDK 的 `Arm` 没有 `port` 属性): 前端
        看到 `connected`, 状态帧却永远不来, 日志里一个错都没有 —— 排障时这是最坏的一种
        失败。故这里一律转成 error 态报出来 (`test_connect_completion_failure_...`)。
        """
        serial = "fake" if self._fake else ports.serial_for_port(target)
        with self._lock:
            if self._connect_gen != gen or self._stop.is_set():
                stale = True
            else:
                stale = False
                # Gate commands before publishing the new connection.
                if not self._fake:
                    self._zeroing.load_limits(serial, arm)
                self._arm = arm
                self._status = "connected"
                self._last_error = None
                self._resolved_port = target
                self._arm_serial = serial
                self._connected_at = time.monotonic()
                # 新链路 = 新会话账目; 上一条链路留下的"结果未知"不许带过来。
                self._clear_motion_unknown_locked()
                self._reset_fault_state_locked()
        if stale:
            # 握手/自愈期间用户按了「断开」(或进程在收尾) —— 这个会话没人要了。
            # ⚠ 必须在这里把它关掉: 否则串口被一个「已断开」的会话占着。
            log.info("链路建成时已被断开/关闭, 丢弃它: port=%s", target)
            obs.emit(obs.CONNECT_DISCARDED,
                     body=f"链路建成时已被断开/关闭, 丢弃 {target}",
                     fields={"port": target, "reason": "disconnected_during_handshake"},
                     trace_id=trace)
            self._close_arm(arm)
            return False
        # 记住这个口 —— 下次启动/不带口的连接先试它 (只是提示, 见 `_connect_candidates`)。
        # ⚠ 只在**连上之后**记: 记一个连不通的口, 会让下一次的默认选择和"上次能用"无关。
        # ⚠ 放在锁外: 这是文件 I/O, 不该占着会话锁。代价是 `connected` 比这一笔**先**
        #   被看见 (状态在上面那个锁块里就发布了)。这是可接受的: 唯一读这条记录的是
        #   `_connect_candidates`, 而它只在 `connect()` 里被调用, `connect()` 又跑在同一
        #   条单线程执行器上 —— 下一次连接必然排在这次 `_open` 之后, 那时这一笔已经落地。
        self._port_store.remember(target)
        try:
            verify = getattr(self._zeroing, "verify_restore", None)
            if callable(verify):
                verify(arm)
            log.info("已连接: port=%s firmware=%s n=%d cart=%s",
                     target, arm.firmware, arm.n,
                     getattr(arm, "_cart_supported", None))
            obs.info(obs.CONNECT_SUCCEEDED,
                     body=f"已连接: {target} (固件 {arm.firmware or '未识别'}, "
                          f"{int(getattr(arm, 'n', 0) or 0)} 轴)",
                     fields={"port": target, "firmware": arm.firmware or "",
                             "n": int(getattr(arm, "n", 0) or 0),
                             "cart": bool(getattr(arm, "_cart_supported", False)),
                             # 现场归因就靠这一条: "笛卡尔不可用"是探测没答还是固件确报,
                             # 决定下一步查链路还是刷固件 (见 `arm_info`)。
                             "cart_probe_silent": bool(
                                 getattr(arm, "_cart_probe_silent", False)),
                             "fake": self._fake},
                     trace_id=trace)
            self._broadcast({"t": "conn", **self.arm_info()})
            self._start_polling()
        except Exception as e:  # noqa: BLE001
            log.exception("连接收尾失败 (已转为 error 态)")
            obs.error(obs.CONNECT_FAILED, body=f"连接收尾失败: {type(e).__name__}: {e}",
                      fields={"port": target, "phase": "commit"},
                      exception=e, trace_id=trace)
            self._connect_failed(e, arm, gen)
            return False
        return True

    def disconnect(self) -> bool:
        """断开 (幂等) —— 未连接时是 no-op 并返回 `False`。

        收尾顺序: 停状态轮询 → 停 SDK 会话。`close()` 自己幂等, 且它内部会先收
        零重力保活线程再关链路 (SDK `Arm.close()` 的既定顺序, 不重复一遍)。

        ⚠ **握手在途时也算「停掉了东西」并返回 `True`** —— 否则「连接中按断开」会
        被报成 no-op, 而实际发生的是取消了一次连接。**断线自愈在途时同理**: 那也是一次
        正在进行的连接尝试 (`_recovering`), 报 no-op 会让前端以为"本来就没在连"。
        """
        self._zeroing.request_stop()
        with self._lock:
            # 先作废在途握手/自愈: 否则 `_open`/`_recover_link` 会在本方法返回**之后**
            # 把它连上, 用户按了断开却看到 connected (上一版的真 bug, 由 `test_...` 钉住)。
            self._connect_gen += 1
            # 在途回放/录制必须尽快收手: 否则断开/关窗会排在几分钟的流式回放后面。
            if self._active_replay is not None:
                self._active_replay.cancel.set()
            if self._active_record is not None:
                self._active_record.cancel.set()
            if self._active_jog is not None:
                self._active_jog.abort.set()
                self._active_jog.cancel.set()
            if self._arm is None:
                was_busy = self._status == "connecting" or self._recovering
                self._status = "disconnected"
                self._last_error = None
                self._resolved_port = None
                obs.info(obs.DISCONNECTED, body="断开 (当时没有链路)",
                         fields={"cancelled": bool(was_busy)})
                return was_busy
        self._zeroing.wait_stopped()
        self._zeroing.reset()
        self._stop_polling()
        self._stop_follow_hold()
        arm = self._take_arm()
        if arm is not None:
            close_future = self._executor.submit(self._close_arm, arm)
            with self._lock:
                self._last_close = close_future
        with self._lock:
            self._state = None
            self._state_dict = None
            self._state_stamp = 0.0
            self._last_emit_key = None
            self._zero_g_since = None
            self._motion_count = 0
            self._clear_motion_unknown_locked()
            self._reset_fault_state_locked()
            self._status = "disconnected"
            self._last_error = None
            closed_port = self._resolved_port
            self._resolved_port = None
        obs.info(obs.DISCONNECTED, body="已断开机械臂连接",
                 fields={"port": closed_port, "had_link": arm is not None})
        self._broadcast({"t": "conn", **self.arm_info()})
        return True

    def _take_arm(self) -> Optional[Arm]:
        with self._lock:
            arm, self._arm = self._arm, None
            return arm

    @staticmethod
    def _close_arm(arm: Arm) -> None:
        try:
            arm.close()
        except Exception:  # noqa: BLE001 - 收尾失败不该炸掉进程
            log.warning("关闭会话时抛出异常 (已忽略)", exc_info=True)

    def _connect_error_text(self, exc: BaseException) -> str:
        """连接失败的那句话 —— 检测到板子停在 DFU 里时, 必须把它说出来。

        ⚠ 这是操作员最容易撞上的一次误诊: 板子烧到一半/中途复位, 停在 ROM
        bootloader 里, 串口自然不枚举 —— 于是界面说"未发现设备", 人就去找线、换口、
        重装驱动, 而它其实只需要再烧一次 (或断电重上电)。两种情况的下一步动作相反,
        所以这句话要分开说。

        ⚠ 只在**传输层**失败 (`TransportError`: 口找不到/打不开/握手时链路断) 上补这句
        —— 那是"USB/端口"这一层的事。协议层或命令导致的失败与 DFU 无关, 补上只会
        把两种故障混成一句。
        """
        text = f"{type(exc).__name__}: {exc}"
        if not isinstance(exc, litearm.TransportError):
            return text
        if not self.dfu_status()["present"]:
            return text
        return (f"{text}\n⚠ 检测到一块停在 ROM bootloader (DFU) 的板子 "
                f"(0483:DF11): 它不在应用态, 所以没有串口。请到「设置 → 固件升级」"
                f"直接烧录, 或断电重新上电")

    def _connect_failed(self, exc: BaseException, arm: Optional[Arm],
                        gen: Optional[int] = None,
                        candidates: Optional[List[str]] = None) -> None:
        """连接（或连接收尾）失败 —— 落 `error` 态并推一条带原因的 `conn`。

        ⚠ **必须把异常转成状态, 不许让它逃出去**: 本方法跑在命令执行器的那条 Future
        上, 而那条 Future 没人读取 —— 逃出去就是静默失败 (前端停在 connecting, 日志
        一片安静)。

        ⚠ `gen` 对不上说明这次握手已被 `disconnect()`/`close()` 作废: 此时**不能**把
        状态改写成 `error` —— 用户按的是「断开」, 不是「连接失败」。

        ⚠ **落状态排在探 DFU 之前**。探 DFU 是一次真正的 USB 枚举 (几十毫秒起), 而
        `connect()` 在 `connecting` 期间一律拒绝 (`if self._status == "connecting":
        return False`)。把枚举排在落状态之前, 就是让"这次失败还没收尾"与"下一次重试"
        之间多出一个**长达一次枚举**的窗口 —— 界面在那里点「连接」会被判成"正在连接中",
        点了什么都不发生 (而那个窗口在旧实现里只够覆盖几次赋值)。
        """
        if arm is not None:
            self._close_arm(arm)
        # 先落状态 (短临界区), 再出锁枚举, 最后回填细节 —— 顺序的理由见上面的 ⚠。
        provisional = f"{type(exc).__name__}: {exc}"
        with self._lock:
            if gen is not None and self._connect_gen != gen:
                log.info("握手失败时已被断开/关闭, 不上报 error: %s: %s",
                         type(exc).__name__, exc)
                obs.emit(obs.CONNECT_DISCARDED,
                         body="握手失败, 但这次连接已被断开/关闭作废",
                         fields={"error_kind": type(exc).__name__,
                                 "reason": "superseded"},
                         exception=exc)
                return
            self._arm = None
            self._status = "error"
            self._last_error = provisional
            self._resolved_port = None
        # ⚠ 探测 DFU 要碰 USB, **在锁外**做 (与 `_execute_command` 里"不拿着锁枚举"同一条
        #   纪律: 状态轮询线程也在等这把锁)。回填的只是**细节**: 这段窗口里读到
        #   `_last_error` 的人 (一次 `/api/health`、一次握手快照) 拿到的是没有 DFU 那句话
        #   的版本 —— 仍然是真话, 只是不够具体; 而界面那条 `conn` 在下面发, 已经完整。
        error_text = self._connect_error_text(exc)
        with self._lock:
            # 枚举这段时间里可能已经有人发了新的一次连接 (或按了「断开」): 状态归它,
            # 这条失败只配留在日志里 —— 更不许把过期的文案盖上去。
            superseded = gen is not None and self._connect_gen != gen
            if not superseded:
                self._last_error = error_text
        if superseded:
            log.info("失败收尾期间已被新的一次连接/断开取代: %s: %s",
                     type(exc).__name__, exc)
            return
        log.warning("连接失败: %s", self._last_error)
        # ⚠ 这里是**所有**连接失败的收口 (握手、dial、收尾), 所以终局记录只在这里发一次。
        # 调用方若再补一条, 一条失败的连接会留下两条 `session.connect.failed` ——
        # 页面上的"几次失败"就成了两倍。
        obs.error(obs.CONNECT_FAILED, body=f"连接失败: {self._last_error}",
                  fields={"port": self._port or "auto", "fake": self._fake,
                          "error_kind": type(exc).__name__,
                          # 试过哪些口是排障的第一手材料 ("我明明插着它"), 而它只有
                          # 候选循环那一层知道。
                          **({"candidates": candidates} if candidates else {})},
                  exception=exc)
        self._broadcast({"t": "conn", **self.arm_info()})

    # ------------------------------------------------------------------ 链路存活 / 自愈
    def _note_link_lost(self, arm: Arm, reason: str) -> bool:
        """链路**可观测地**断了 —— 落 `error` 态、推一条 conn, 并按需起自愈。

        两个调用点, 两条独立的观测 (issue #48 的第 2、3 层):

        * `_poll_once` —— 固件那条 100Hz 被动状态流停了 (`LINK_STALE_AFTER_S`);
        * `execute` —— 某条命令撞上 `TransportError` (写不出去 / 读线程已死)。

        ⚠ **判据是"仍然是我正在用的那条链路"** (`self._arm is arm` 且状态还是
        `connected`): 断开、重连、收尾都可能与本方法并发, 那时旧 arm 的失败**不是**这个
        会话的现状。少了这条, 一次 `disconnect()` 之后的迟到失败会把状态改写成 error。

        ⚠ 端口在这里**清掉** (`_resolved_port = None`): `conn` 帧必须老实说"现在没有
        链路", 而不是继续报那个已经消失的 `/dev/ttyACM1` (issue #48 的实测: 那个端口
        名僵了近三个小时)。真正的端口名由自愈重新解析出来后重新填上。
        """
        with self._lock:
            # ⚠ 升级在途时链路"消失"是**我们主动把设备交出去的**, 不是掉线。这时起
            #   自愈线程去重连, 会跟烧录器抢同一个 USB 设备; 而升级线程自己负责把
            #   设备接回来 (见 `_upgrade_reconnect`)。这是本功能最容易踩的一处:
            #   少了这条, 升级必然与自愈打架。
            if self._upgrading:
                return False
            if self._arm is not arm or self._status != "connected":
                return False
            self._arm = None
            self._status = "error"
            self._last_error = f"链路已断开: {reason}"
            last_port = self._resolved_port
            self._resolved_port = None
            # 清掉最后一帧好数据: 断线之后不许再有人拿它当"现在"。
            self._state = None
            self._state_dict = None
            self._state_stamp = 0.0
            self._last_emit_key = None
            self._zero_g_since = None
            self._reset_fault_state_locked()
            if self._active_replay is not None:
                self._active_replay.cancel.set()
            if self._active_record is not None:
                self._active_record.cancel.set()
            if self._active_jog is not None:
                self._active_jog.abort.set()
                self._active_jog.cancel.set()
            self._clear_motion_unknown_locked()
            # ⚠ 死链路与「会话里没有 arm」**同一个临界区**发布: 一旦 `_arm` 变成 None,
            #    `connect()` 就可能进来 dial; 若这时 `_retired_arm` 还没登记上, 那次
            #    打开会绕开 `_dial_and_claim` 的 drain, 撞上旧句柄仍占着的串口 —— 又是
            #    SDK 进程内登记表那条「已被本进程内另一个传输占用」。窗口只有后面的
            #    log/obs/broadcast 那么长, 但它是同一条错误, 所以登记与清空必须一起落章。
            self._retired_arm = arm
            gen = self._connect_gen
            reconnect = self._reconnect
        self._zeroing.request_stop()
        self._zeroing.abort_holding()
        self._stop_follow_hold()
        log.warning("链路已断开 (port=%s): %s", last_port, reason)
        obs.warning(obs.LINK_LOST,
                    body=f"链路已断开 ({last_port or '未知端口'}): {reason}",
                    fields={"port": last_port, "reason": reason,
                            "auto_reconnect": bool(reconnect)})
        self._broadcast({"t": "conn", **self.arm_info()})
        if not reconnect:
            # 没开自愈: 旧链路仍然要收掉 (它占着串口), 但**不**排在那条可能阻塞
            # 十几秒的命令执行器后面 —— 排进去会让"想手动重连"也一起等。
            # 它已在上面登记进 `_retired_arm`: 手工重连若先到 (`_dial_and_claim` 会先
            # 收掉它), 就不会与这条关闭线程抢同一个端口。
            threading.Thread(target=self._drain_retired_serialized,
                             name="litearm-close-dead", daemon=True).start()
            return True
        th = threading.Thread(target=self._recover_link, args=(gen, last_port),
                              name="litearm-reconnect", daemon=True)
        with self._lock:
            self._recovering = True
            self._recover_thread = th
        th.start()
        return True

    def _recover_candidates(self, hint: Optional[str]) -> List[str]:
        """自愈时按什么顺序试哪些口 —— 与 `_connect_candidates` 的差别见那里。

        顺序 = **上次真正连上的口** → 显式 `--port` → 自动发现。前两个都可能已经消失
        (设备重新枚举后节点名会变: 实测 `/dev/ttyACM1` → `/dev/ttyACM0`), 所以**必须**
        留着最后那条发现通道 —— 它才是"把这台臂找回来"的依据。
        """
        if self._fake:
            return [self._port or "fake"]
        out: List[str] = []
        for cand in (hint, self._port, self._port_finder()):
            if cand and cand not in out:
                out.append(cand)
        return out

    def _recover_link(self, gen: int, hint: Optional[str],
                      trace: Optional[str] = None) -> None:
        """断线自愈 —— 关掉死链路, 重新解析 CDC 设备, 在窗口内重试建会话。

        窗口 (`_reconnect_window`) 与间隔 (`_reconnect_period`) 见两个常量的说明。三条
        退出路径, 每条都必须**不留下半个会话**:

        * 成功 ⇒ `_commit_link` 认领它 (那里有代次守卫, 被作废就自己把 arm 关掉);
        * 操作员在别处按了连接/断开, 或进程收尾 (`_connect_gen` 变了 / `_stop` 置上)
          ⇒ 直接让位, **不动状态** (那是调用方的事);
        * 窗口用尽 ⇒ 把"试过多少次、最后一句为什么"写进 `error` 再推一条 `conn` ——
          issue #48 要的是"要么自愈, 要么明确告诉操作者", 不是静默重试到天荒地老。
        """
        # ⚠ 先关死链路**再**重试: 进程内那张 `port -> 持有者` 登记表按端口名判重
        # (`transport._claim_port`), 同一个节点名重新枚举回来时, 不先放掉旧句柄就永远
        # 打不开。死链路由 `_note_link_lost` 放进 `_retired_arm`, 这里与 `_dial` 放在
        # 同一把 `_dial_lock` 下收掉 —— 手工重连若同时发生, 谁先拿到锁谁先做完, 不会
        # 出现两条传输抢同一个端口。这一步放在自愈线程上而不是命令执行器上 —— 后者
        # 可能正被一条阻塞到 `move_timeout` 的运动命令占着。
        with self._dial_lock:
            self._drain_retired()
        try:
            deadline = time.monotonic() + self._reconnect_window
            attempts = 0
            last_detail = ""
            while not self._stop.is_set():
                if self._connect_gen != gen:
                    return                      # 用户手动连/断 ⇒ 让位, 不碰状态
                attempts += 1
                targets = self._recover_candidates(hint)
                if not targets:
                    last_detail = "没有发现可用的 STM32 CDC 设备"
                for target in targets:
                    if self._connect_gen != gen or self._stop.is_set():
                        return
                    try:
                        arm = self._dial_and_claim(target, gen, trace)
                    except Exception as e:  # noqa: BLE001 - 设备还没回来是**预期结局**
                        last_detail = f"{target}: {type(e).__name__}: {e}"
                        log.info("自愈第 %d 次尝试失败: %s", attempts, last_detail)
                        obs.info(obs.RECOVER_FAILED,
                                 body=f"自愈第 {attempts} 次尝试失败: {last_detail}",
                                 fields={"port": target, "attempt": attempts,
                                         "error_kind": type(e).__name__},
                                 trace_id=trace)
                        continue
                    if arm is not None:
                        log.info("链路已恢复: port=%s (第 %d 次尝试)", target, attempts)
                        obs.info(obs.LINK_RECOVERED,
                                 body=f"链路已恢复: {target} (第 {attempts} 次尝试)",
                                 fields={"port": target, "attempt": attempts},
                                 trace_id=trace)
                        return
                    # 认领失败: 要么代次被作废 (用户手动连/断), 要么收尾那一步抛了错
                    # (`_commit_link` 两种情况都已经把这条 arm 关掉并落好状态) ⇒ 收工。
                    return
                if time.monotonic() >= deadline:
                    break
                self._stop.wait(self._reconnect_period)
            with self._lock:
                if self._connect_gen != gen or self._stop.is_set():
                    return
                self._last_error = (f"链路已断开, 自动重连 {attempts} 次未成功"
                                    f" ({self._reconnect_window:.0f}s 内): {last_detail}")
            log.warning("自愈窗口用尽: %s", self._last_error)
            obs.error(obs.RECOVER_GAVE_UP, body=f"自动重连失败: {self._last_error}",
                      fields={"attempts": attempts,
                              "window_s": round(self._reconnect_window, 1),
                              "detail": last_detail or "没有发现可用的 STM32 CDC 设备"},
                      trace_id=trace)
            self._broadcast({"t": "conn", **self.arm_info()})
        except Exception as e:  # noqa: BLE001 - 自愈线程不许带着栈死掉
            # 设备发现 (用户注入的 `port_finder`) 或 SDK 构造都可能抛意料之外的东西。
            # 会话留在 `error` 态 (下面 finally 会落下 `_recovering`), 由操作员手工重连。
            log.exception("断线自愈异常结束 (会话停在 error 态, 需手工重连)")
            obs.error(obs.RECOVER_ERROR,
                      body=f"断线自愈异常结束, 会话停在 error 态: {type(e).__name__}: {e}",
                      fields={"error_kind": type(e).__name__},
                      exception=e, trace_id=trace)
        finally:
            with self._lock:
                # ⚠ 只清**自己**那次: 极窄的窗口里新一次断线可能已经起了新的自愈线程,
                # 无条件置 False 会把它标成"没在自愈", 于是 `disconnect()` 误报 no-op。
                if self._recover_thread is threading.current_thread():
                    self._recovering = False

    def close(self) -> None:
        """整个守护进程收尾 (幂等) —— 停轮询、停执行器、关会话。

        ⚠ **退出时不主动失能**。进程一走链路就断, 但"电机是否还使能"是固件的状态,
        不是本进程该替操作员决定的事: `movej` 到位后的持位由固件自己喂命令看门狗,
        链路断了也会继续撑着; 零重力 / 连续伺服 / MIT 等模式在链路断开 0.1s 后由
        固件转入 fail-soft。要让臂掉力矩, 由操作员在关窗前按「失能」或「STOP」——
        退出路径不替他们做这个决定。

        ⚠ 与 `disconnect()` 一致: 两者都只结束会话, 不碰使能状态。
        """
        self._stop.set()
        # 作废在途握手: 收尾时建起来的 arm 没人会关, 会一直占着串口。
        with self._lock:
            self._connect_gen += 1
            # 收尾不能被一条几分钟的流式回放/录制拖住: 通知它立刻收尾。
            if self._active_replay is not None:
                self._active_replay.cancel.set()
            if self._active_record is not None:
                self._active_record.cancel.set()
            if self._active_jog is not None:
                self._active_jog.abort.set()
                self._active_jog.cancel.set()
            self._zeroing.request_stop()
        self._zeroing.wait_stopped()
        self._zeroing.reset()
        self._stop_polling()
        self._stop_follow_hold()
        # 先等在途命令收尾, 免得关链路时还有命令在写。只读通道也一起等:
        # 一条在途的 `get_tcp` 同样会在链路关上之后报 NotConnected, 但它手里的
        # SDK 读线程/应答队列不该与 `Arm.close()` 抢同一个会话。
        self._executor.shutdown(wait=True)
        self._read_executor.shutdown(wait=True)
        self._readback_executor.shutdown(wait=True)
        self._fault_executor.shutdown(wait=True)
        self._takeover_executor.shutdown(wait=True)
        self._supersede_executor.shutdown(wait=True)
        self._record_executor.shutdown(wait=True)
        arm = self._take_arm()
        if arm is not None:
            self._close_arm(arm)
            with self._lock:
                self._status = "disconnected"
        self._safety_executor.shutdown(wait=True)
        obs.info(obs.SESSION_CLOSED, body="守护进程收尾: 会话已关闭",
                 fields={"had_link": arm is not None})

    # ------------------------------------------------------------------ 状态轮询
    def _start_polling(self) -> None:
        self._stop_polling()
        self._poll_stop.clear()
        th = threading.Thread(target=self._poll_loop, name="litearm-state-poll",
                              daemon=True)
        with self._lock:
            self._poll_thread = th
        th.start()

    def _stop_polling(self) -> None:
        """停轮询线程并**等它真的退出** —— 判据是它自己的事件, 不是"等满 1s"。

        ⚠ 上一版只清引用再 `join(1.0)`, 而循环判的是 `_stop` ⇒ 它永不退出:
        `disconnect()` 每次白等满 1s、每次重连多留一条 50Hz 空转线程 (实测确认)。
        断线自愈要反复"停轮询 → 重连 → 再起轮询", 所以这条必须先修。
        """
        self._poll_stop.set()
        with self._lock:
            th, self._poll_thread = self._poll_thread, None
        if th is not None and th.is_alive() and th is not threading.current_thread():
            th.join(timeout=1.0)

    def _poll_loop(self) -> None:
        """50Hz 状态轮询 —— **只读 SDK 缓存帧, 不发串口帧**。

        三条纪律:

        * **自己节流**: 每条循环末尾按 `_poll_period` 补睡到周期, 不依赖帧到达速率;
        * **拿不到状态不抛栈、不刷日志**: `get_state()` 取不到帧时返回 `Msg(value=None)`,
          链路断了会抛 `TransportError` —— 两种都只是"这一拍没有状态", 静默跳过。
          真要报的故障由固件 flags 表达 (随状态帧上来), 不在这里重复刷屏;
        * **节流推送**: 状态**内容**变了 (或故障面变了) 立即推; 否则按
          `_state_push_interval` 限频 (50Hz 全灌 WS 没有意义)。

        ⚠ **"只读缓存"的代价是这一层看不见断线** (issue #48 的第 2 层): 设备一拔, 缓存
        永远回最后一帧好数据, 于是广播把同一帧一直重放。所以"这一拍还有没有新帧"必须
        单独判 —— 见 `_poll_once` 开头的存活判据。
        """
        while not (self._stop.is_set() or self._poll_stop.is_set()):
            # ⚠ 两个时钟: `perf_counter` 用于轮询节拍与推送节流 —— Windows 的
            # `time.monotonic()` 只有 ~15.6ms 分辨率, 20ms 周期会被量成
            # 15.6/31.2ms, 推送随之掉到 ~31Hz; `monotonic` 只用于和 SDK
            # `Msg.timestamp` (也是 monotonic) 比较的链路存活判据。
            t0 = time.perf_counter()
            mono_now = time.monotonic()
            event = None
            try:
                event = self._poll_once(mono_now)
            except Exception:  # noqa: BLE001 - 轮询线程绝不能死
                log.debug("状态轮询这一拍失败 (已跳过)", exc_info=True)
            if event is not None:
                self._broadcast(event)
            rest = self._poll_period - (time.perf_counter() - t0)
            if rest > 0:
                # ⚠ **不要改回 `self._poll_stop.wait(rest)`。** Windows 上等待对象
                # (Event/Condition) 的定时粒度是系统 tick(默认 15.6ms), 20ms 的等待
                # 会被抬到 ~31ms ⇒ 50Hz 直接掉成 ~33Hz(实测 Windows 11 + Python 3.14:
                # `Event.wait(0.02)` 中位 30.64ms, `time.sleep(0.02)` 中位 20.27ms)。
                # `time.sleep` 在 Python 3.11+ 的 Windows 上走高精度可等待定时器,
                # 所以补睡本身是准的; 节拍与推送判据另外用 `perf_counter` 计时, 见上。
                # 代价只是"停止轮询"最多多等一拍(≤20ms) —— `_stop_polling` 的 join
                # 上限是 1s, 这点延迟无关紧要。
                time.sleep(rest)

    def _poll_once(self, now: float) -> Optional[dict]:
        arm = self._arm
        if arm is None:
            return None
        try:
            msg = arm.get_state()
        except Exception:  # noqa: BLE001 - 见 `_poll_loop` 的三条纪律
            return None
        if self._is_link_stale(msg, now):
            # ⚠ 判死之后**什么都不推**: 最后一帧好数据已经在 `_note_link_lost` 里清掉了。
            self._note_link_lost(
                arm,
                f"{now - (msg.timestamp or self._connected_at):.1f}s 没有新的状态帧"
                f" (固件 100Hz 被动流中断)")
            return None
        state = msg.value
        if state is None:
            return None
        fault_events: List[Tuple[str, str, dict]] = []
        sample_due = False
        # 标零作业进行中 (不含完成后的保持) 也算在途运动; 保持只是静止使能。
        zeroing_busy = self._zeroing.busy()
        with self._lock:
            self._state = state
            self._state_stamp = now
            ts = float(getattr(msg, "timestamp", 0.0) or 0.0)
            if ts >= self._arm_enabled_hint_at:
                self._arm_enabled_hint = bool(getattr(state, "enabled", False))
            # 先在旧 unknown 状态下观察这一帧是否静止; 清掉后下面的 state 串才会
            # 从 moving 回到 ready, 并且 `_last_emit_key=None` 会强制推这一拍。
            self._observe_motion_unknown_locked(state, now)
            self._sync_fault_detail_locked(arm, state)
            self._state_dict = statemap.state_to_dict(
                state,
                enabled=bool(getattr(state, "enabled", False)),
                zero_g_active=self._zero_g_active_locked(),
                motion_in_flight=(self._motion_in_flight_locked()
                                  or zeroing_busy),
                fault_detail=self._fault_detail,
            )
            self._last_arm_enabled = bool(self._state_dict.get("enabled"))
            doc = dict(self._state_dict)
            fault_events = self._fault_events_locked(doc)
            # 推送判据: "内容变了" = 派生状态串 / 故障面 / 逐轴误差 任一变化。
            # 只看 state 串会漏掉"同一模式下温度/误差在变"这类该让面板刷新的事。
            key = (doc["state"], doc["faulted"], doc["cartBusy"], tuple(doc["errs"]),
                   doc["jointFault"], doc["dropHoldReason"],
                   tuple((r["joint"], r["reason"]) for r in doc["faultReasons"]))
            changed = key != self._last_emit_key
            # ⚠ 推送节流用 perf_counter, 不用 `now`: Windows 的 monotonic 分辨率
            # 是 ~15.6ms, 20ms 的 due 判据会隔一拍才成立。1ms 容差吸收 sleep 抖动,
            # 否则 19.99ms 的实际周期也会退化成"隔一拍推一次"。
            emit_now = time.perf_counter()
            due = (emit_now - self._last_emit_at) >= (self._state_push_interval - 0.001)
            push = changed or due
            if push:
                self._last_emit_key = key
                self._last_emit_at = emit_now
                # ⚠ 采样记录的节拍与**推送**节拍是两件事: 推送 50Hz/变化即推, 采样 1Hz。
                sample_due = (now - self._last_sample_at) >= SAMPLE_RECORD_INTERVAL_S
                if sample_due:
                    self._last_sample_at = now
        # 记录在锁外发: `obs.emit` 要走广播扇出, 不该在持有会话锁时做。
        for fault_event in fault_events:
            self._emit_obs_event(fault_event)
        if not push:
            return None
        if sample_due:
            self._note_sample(doc)
        return {"t": "state", "stamp": round(now, 4), "state": doc}

    def _note_sample(self, doc: dict) -> None:
        """把这一拍的状态落成一条**采样记录** —— 与事件同一套 schema, `kind=sample`。

        ⚠ 它只写 `fields`, 不写 `body` 之外的任何文本: 采样是数值记录, 页面要拿它画
        趋势、算最大值, 不是拿它读句子。
        """
        obs.debug(obs.STATE_SAMPLE, body=f"state={doc.get('state', '')}",
                  fields=sample_fields(doc))

    # ------------------------------------------------------------ 故障详情 (0x51)
    def _reset_fault_state_locked(self) -> None:
        """清掉故障详情缓存 —— 断开/换链路时调用 (调用方须持 `self._lock`)。"""
        self._fault_detail = None
        self._fault_bits = 0
        self._fault_gen += 1
        self._fault_seen = set()
        self._fault_latch_key = (0, False)

    def _forget_fault_detail_locked(self) -> None:
        """`clear_faults` / `reset` 成功后作废缓存, 同一个位图再锁存时重新查询。"""
        self._fault_detail = None
        self._fault_bits = 0
        self._fault_gen += 1
        self._fault_seen = set()

    def _sync_fault_detail_locked(self, arm: Arm, state: Any) -> None:
        """[1.12.3] 状态帧 bit11 -> 按需查询 `GET_FAULT 0x51`。

        与 `litearm-tool-stm32` 同一条触发规则: 只在 `joint_fault` 位图变化时查一次,
        正常运行时零往返; 旧固件没有 bit11, 直接保持"原因不可知"。调用方须持
        `self._lock`。
        """
        jf = int(getattr(state, "joint_fault", 0) or 0)
        available = bool(getattr(state, "fault_detail_available", False))
        if not available or jf == 0:
            if (self._fault_detail is not None or self._fault_bits != jf
                    or self._fault_seen):
                self._fault_detail = None
                self._fault_gen += 1
                self._fault_seen = set()
            self._fault_bits = jf
            return
        if jf == self._fault_bits or self._fault_query_inflight:
            return
        if getattr(arm, "get_fault_detail", None) is None:
            # 旧 SDK 不认识 0x51: 保持"原因不可知", 别每帧重试。
            self._fault_bits = jf
            return
        # 位图变了: 上一份 0x51 结果不再描述当前锁存, 先清掉再查, 免得挂着旧原因。
        self._fault_detail = None
        self._fault_seen = set()
        self._fault_gen += 1
        self._fault_bits = jf
        gen = self._fault_gen
        self._fault_query_inflight = True
        self._fault_executor.submit(
            self._run_fault_detail_query, arm, gen, jf)

    def _run_fault_detail_query(self, arm: Arm, gen: int, bits: int) -> None:
        """在 `_fault_executor` 上读一次 0x51 并把结果装进状态帧缓存。

        `_fault_query_inflight` 只在 `_sync_fault_detail_locked` 见到它为假时
        才提交下一条查询, 所以同一时刻至多一条在途; 这里结束时直接清掉即可。
        """
        detail = None
        error: Optional[BaseException] = None
        try:
            detail = arm.get_fault_detail()
        except Exception as e:  # noqa: BLE001 - 查询失败只降级为"原因不可知"
            error = e
        event = None
        with self._lock:
            self._fault_query_inflight = False
            same_link = self._arm is arm and self._status == "connected"
            if not same_link or gen != self._fault_gen:
                return
            state = self._state
            jf_now = (int(getattr(state, "joint_fault", 0) or 0)
                      if state is not None else 0)
            if detail is None or jf_now != bits:
                if error is not None:
                    log.debug("读故障详情失败: %s: %s",
                              type(error).__name__, error)
                return
            self._fault_detail = detail
            self._last_emit_key = None          # 下一拍立即推带原因的帧
            event = self._fault_detail_event_locked(state, detail)
        if event is not None:
            self._emit_obs_event(event)

    @staticmethod
    def _fault_detail_event_locked(state: Any, detail: Any):
        pairs = statemap.fault_reasons(state, detail)
        summary = "、".join(f"J{r['joint']}={r['reason']}" for r in pairs) or "—"
        tick = int(getattr(detail, "fault_tick", 0) or 0)
        cause = int(getattr(detail, "fault_cause", 0) or 0)
        drop = int(getattr(detail, "drop_hold_reason", 0) or 0)
        return (
            obs.ARM_FAULT_DETAIL,
            f"故障详情 0x51: fault_tick={tick} cause={cause} "
            f"原因={summary} drop_hold={drop}",
            {
                "fault_tick": tick,
                "fault_cause": cause,
                # 与 litearm-tool-stm32 的日志字段同口径: axes/reasons 用 0 基轴号。
                "fault_axes": [r["joint"] - 1 for r in pairs],
                "fault_reasons": [[r["joint"] - 1, r["reason"]]
                                  for r in pairs],
                "drop_hold_reason": drop,
                "joint_fault": (int(getattr(state, "joint_fault", 0) or 0)
                                if state is not None else 0),
            },
        )

    def _fault_events_locked(self, doc: dict) -> List[Tuple[str, str, dict]]:
        """这次状态帧新出现的锁存/按轴原因 -> 待发日志事件 (调用方持锁)。

        `fault_axes` / `fault_reasons` 沿用 SDK 与 tool-stm32 的 0 基轴号;
        新原因事件 `joint` 为 1 基 (与状态帧 `fault[].joint` 一致)。
        """
        events: List[Tuple[str, str, dict]] = []
        latch_key = (int(doc.get("jointFault", 0) or 0),
                     bool(doc.get("faulted", False)))
        if latch_key != self._fault_latch_key:
            self._fault_latch_key = latch_key
            if latch_key[0] or latch_key[1]:
                reasons = doc.get("faultReasons") or []
                axes = "、".join(
                    f"J{a + 1}" for a in doc.get("faultAxes") or []) or "—"
                summary = "、".join(
                    f"J{r['joint']}:{r['reason']}" for r in reasons) or "—"
                events.append((
                    obs.ARM_FAULT_LATCHED,
                    f"故障锁存: mode={doc.get('modeName', '?')} "
                    f"enabled={bool(doc.get('enabled'))} "
                    f"flags=0x{int(doc.get('flags', 0) or 0):04X} "
                    f"joint_fault=0x{latch_key[0]:04X} 断轴={axes} 原因={summary}",
                    {
                        "mode": doc.get("modeName", "?"),
                        "enabled": bool(doc.get("enabled")),
                        "flags": int(doc.get("flags", 0) or 0),
                        "flag_names": list(doc.get("flagNames") or []),
                        "joint_fault": latch_key[0],
                        "fault_axes": list(doc.get("faultAxes") or []),
                        "fault_reasons": [[r["joint"] - 1, r["reason"]]
                                          for r in reasons],
                        "drop_hold_reason": int(
                            doc.get("dropHoldReason", 0) or 0),
                        "fault_detail": str(doc.get("faultDetail", "")),
                        "fault_detail_available": bool(
                            doc.get("faultDetailAvailable", False)),
                    },
                ))
        cur = {(int(r["joint"]), int(r["reason"]))
               for r in (doc.get("faultReasons") or [])}
        for joint, reason in sorted(cur - self._fault_seen):
            events.append((
                obs.ARM_FAULT_DETECTED,
                f"故障轴 J{joint} {_fault_reason_title(reason)}",
                {"joint": joint, "reason": reason},
            ))
        self._fault_seen = cur
        return events

    @staticmethod
    def _emit_obs_event(event: Tuple[str, str, dict]) -> None:
        name, body, fields = event
        obs.emit(name, body=body, fields=fields)

    def _is_link_stale(self, msg: Any, now: float) -> bool:
        """这一拍还"听得见"这条链路吗 —— 判据是**被动状态流的到达时刻**。

        用 `Msg.timestamp` (SDK 记的"最近一帧状态帧到达时刻", 由它的读线程写) 而不是
        本进程自己的计数: 守护进程被负载拖慢时, 帧仍在到达, 判据不该跟着变糊。

        ⚠ 参照时刻取 `msg.timestamp or self._connected_at`: 连上之后**一帧都没收到过**
        (timestamp 还是哨兵 0.0) 也要能在同一个窗口内判死, 否则"连上了但收不到状态帧"
        会一直报 connected —— 那正是 issue #48 里"顶栏绿着、数字冻住"的另一种形状。
        """
        reference = msg.timestamp or self._connected_at
        if not reference:
            return False
        limit = self._link_stale_after
        with self._lock:
            if self._flash_grace_until > now:
                # 固件正在整扇区擦写 (见 `FLASH_STALL_GRACE_S`): 状态流停了但它没死。
                limit = max(limit, FLASH_STALL_GRACE_S)
        return (now - reference) > limit

    def _note_flash_stall(self) -> None:
        """落一次擦写让路窗口 —— 派发前与返回后各调一次 (理由见 `FLASH_STALL_GRACE_S`)。"""
        with self._lock:
            self._flash_grace_until = time.monotonic() + FLASH_STALL_GRACE_S

    def _zero_g_active_locked(self) -> bool:
        """**调用方须持 `self._lock`** —— 零重力会话是否激活。

        两条判据取或:

        * 会话记录 (`zero_g_start` 收到过、`zero_g_stop` 之后才清) 且**仍在保活窗口内**
          —— 窗口宽于 SDK 的保活周期 (默认 40ms) 一个量级, 免得 50Hz 轮询与 25Hz 保活
          正好错开时闪成 "非零重力";
        * SDK 自己的回答: `Arm.zero_g_active` (公开属性, `arm.py`)。

        ⚠ 这里曾经读 SDK 的**私有** `_zg_thread` (保活线程还活着吗), 换掉它有两个理由。
        一是当时的注释就是错的: 它说公开面上没有这个查询, 而 `zero_g_active` 是个
        **属性**, 一直在。二是线程的活性本来也不等价于"还在零重力里": 线程只有两条出口
        (保活写失败、`zero_g_stop`), 两条都把 `zero_g_active` 置假, 所以线程死 ⇒ 必假;
        反过来不成立 —— `zero_g_stop` 在"线程没在超时内停下"那条路上会置假并把句柄**还**
        回去, 线程还活着 (见 `arm.py` 的 `ZeroGStop` 报错分支), 那时报"零重力中"正是
        操作员最不该看到的答案。
        """
        window = max(0.5, self._poll_period * 25)
        if self._zero_g_since is not None and (time.monotonic() - self._zero_g_since) < window:
            return True
        arm = self._arm
        return bool(arm is not None and arm.zero_g_active)

    # ------------------------------------------------------------------ 命令执行
    def execute(self, m: str, p: Optional[dict] = None, *,
                on_event: Optional[Callable[[dict], None]] = None,
                trace: Optional[str] = None) -> Any:
        """执行一条白名单命令 —— **阻塞**直到 SDK 调用返回 (调用方负责丢线程/线程池)。

        准入判据按顺序 (前三条**在提交之前**判定, 所以是"立刻被拒"而不是"排队再拒"):

        1. 会话已连接 (`NotConnectedCommandError`);
        2. `m` 在白名单里 (`UnknownCommandError`);
        3. 运动互斥 (`MotionBusyError`) —— 在途时新的运动命令立刻被拒, **不排队**。

        通过之后提交到单线程执行器, 由它保证与其它 SDK 调用严格串行。
        ⚠ `estop`/`disable` 走**另一条**执行器 (见 `ENERGY_DOWN_COMMANDS`), 与在途
        运动并行 —— 这是「降能量动作永远可达」的落点。
        返回值是 SDK 原生返回值 (已按需取 `.value` / 转 dict), 由 server 层压成 JSON。

        ⚠ **传输层失败要当场把链路判死** (issue #48 的第 3 层): 命令门控从前只看 `_status`
        这个标志位, 于是"标志位说已连接、每条命令都撞 `[Errno 5]`"能持续几个小时。异常
        照旧往上抛 (调用方要看到失败), 但会话同时落 `error` 态并推一条 `conn` —— 前端
        与守护进程对"现在还能不能指挥这台臂"必须给同一个答案。

        ⚠ **一条命令一条记录** (issue #79 第 3、4 点): 这里是"方法发出 / 值或异常返回"的
        唯一漏斗, 所以 SDK 交互的台账记在这里, 而不是在每个命令实现里各补一次。
        `arm.command.succeeded` 对读操作是 DEBUG (10Hz 的 `get_tcp` 不该写进文件),
        对真正改变机器的命令是 INFO; 失败一律 ERROR; 排队时被更新目标接管的命令
        (正常滑条连发就会发生) 记为 DEBUG 的 `arm.command.superseded`, 不算失败。
        参数经 `obs` 脱敏后才落盘。
        """
        params = dict(p or {})
        span = obs.new_span_id()
        started = time.perf_counter()
        with obs.span(span), obs.trace(trace):
            try:
                value = self._execute_command(m, params, on_event=on_event)
            except Exception as e:  # noqa: BLE001 - 失败照旧往上抛, 这里只记台账
                self._note_command(m, params, None, e,
                                   duration_ms=(time.perf_counter() - started) * 1000,
                                   span=span, trace=trace)
                raise
            self._note_command(m, params, value, None,
                               duration_ms=(time.perf_counter() - started) * 1000,
                               span=span, trace=trace)
            return value

    def _execute_command(self, m: str, params: dict, *,
                         on_event: Optional[Callable[[dict], None]]) -> Any:
        """`execute` 的准入与派发 —— 拆出来只为让台账那一段包住整个调用。"""
        # 会话无关的命令 —— **排在连接判定之前**。DFU 期间设备在 ROM bootloader 里,
        # 恰恰没有会话, 而"校验镜像 / 看进度 / 取消"必须仍然可用。
        if m in SESSION_FREE_COMMANDS:
            return self._run_session_free(m, params)

        with self._lock:
            arm = self._arm
            # ⚠ 升级在途时**先**给 `UpgradeBusyError`, 再谈连接态: 那段时间
            #   `_status` 已经是 `upgrading`, 落到 NotConnected 会把"现在不能下命令"
            #   说成"你没连设备" —— 操作员据此会去点「连接」, 而那正是最不该做的事。
            #   降能量动作(急停/失能)例外, 与运动互斥同一条纪律。
            if self._upgrading and m not in ENERGY_DOWN_COMMANDS:
                raise UpgradeBusyError(m)
            connected = arm is not None and self._status == "connected"
            # ⚠ 连接判定这一段**搬到锁外**: 下一步要问"板子在不在 DFU", 而那要碰 USB
            #   (枚举)。状态轮询线程与其它命令都在等这把锁, 不能拿着锁去枚举。
            #   ⚠ 这一搬把下面的判定切成了两个临界区 —— 这不是新引入的窗口: 准入与
            #   `executor.submit` 本来就不在同一个临界区里 (见下面 dispatch 那一段)。
        if not connected:
            present = self.dfu_status()["present"]
            # ⚠ 唯一一条**没有应用态会话也能开**的硬件命令: 板子已经停在 ROM
            #   bootloader 里时, "先连接再升级"是个死循环 —— 它根本没有应用态可连,
            #   而烧录恰恰是唯一能把它弄回来的事 (见 `_begin_upgrade` 的 `from_dfu`)。
            #   判据必须是"**真的没有会话对象**（`arm is None`）**且**检测到 DFU 设备":
            #   链路半死（`arm` 还在、`_status` 已落 error）不算 —— 那种情况该走常规
            #   路径去修链路, 而不是把一块无关的 DFU 板子烧了。
            if m != "firmware_upgrade" or arm is not None or not present:
                raise NotConnectedCommandError(
                    self._no_session_message(present),
                    reason=(NOT_CONNECTED_DFU_PRESENT if present
                            else NOT_CONNECTED_NO_SESSION))
        #: 只有 `movej` / `movej_sync` 带显式的 `supersede` 才允许接管在途运动 ——
        #: 固件收到新的关节目标会先作废在途笛卡尔规划, 再从当前状态收口 (SDK 称为
        #: 受控接管)。`movel`/`home` 仍受运动互斥, 不许无提示地抢占。
        #: `movej_sync` 是就绪姿态用的同步 PTP; 回零**不**带 supersede, 运动中必须被拒。
        supersede = m in ("movej", "movej_sync") and params.get("supersede") is True
        #: 接管命令在准入锁内取得的单调序号 (见 `_LatestWinsExecutor`) ——
        #: `finally` 也用它判断这条命令超时时是否已被更新的接管取代
        #: （被取代的旧超时不能把 unknown 标回去）。
        supersede_seq: Optional[int] = None
        #: 本条 `trajectory_replay` 的控制块 (准入时登记, finally 里清掉并置 done)。
        replay_control: Optional[_ActiveReplay] = None
        #: 本条 `trajectory_record` 的控制块 (同上)。
        record_control: Optional[_ActiveRecord] = None
        #: 本条 `joint_jog_start` 的控制块 (准入时登记, finally 里清掉并置 done)。
        jog_control: Optional[_ActiveJog] = None
        with self._lock:
            if m not in COMMANDS:
                raise UnknownCommandError(m, sorted(COMMANDS))
            # 标零作业独占机械臂: 执行期间除标零命令与降能量命令外一律拒绝。
            if (self._zeroing.busy() and m not in ZEROING_COMMANDS
                    and m not in ENERGY_DOWN_COMMANDS):
                raise MotionBusyError(m)
            if (self._zeroing.limits_fault()
                    and m in ZEROING_LIMITS_FAULT_BLOCKED_COMMANDS):
                raise self._zeroing.limits_error()
            # ⚠ 与下面的运动互斥/计数在**同一个临界区**里: 更新安装一占位, 这条
            #   已经通过服务层检查的命令就不能再起飞; 反过来, 如果它先完成了准入
            #   与计数, 安装线程读 safety 时必然看到"运动在飞"。
            gate = self._command_gate
            if gate is not None and gate(m):
                raise UpdateInProgressError(m)
            if m == "firmware_upgrade":
                # ⚠ 与 gate 在同一个临界区里占坑。`_begin_upgrade` 还要校验
                #   token/confirm 并枚举 USB, 那段时间 `_upgrading` 仍是 False;
                #   没有这个 pending 标志, 安装线程会读到 "firmware 没在跑" 然后
                #   接受安装, DFU 擦写随重启被切断。
                if self._upgrading or self._upgrade_pending:
                    raise UpgradeBusyError(m)
                self._upgrade_pending = True
            # ⚠ 回放在途时, 别的运动命令**一律**拒绝 —— 包括带 `supersede` 的
            #   `movej`/`movej_sync` (正常互斥判定会把 supersede 放过去) 与
            #   `stop_jog` (它会直接发 movej 抢走 joint_follow 的伺服环)。
            #   停止回放只能走 `trajectory_stop`; 录制也不能在回放期间开始。
            if self._active_replay is not None and (
                    m in MOTION_COMMANDS or m in ("stop_jog", "trajectory_record")):
                raise MotionBusyError(m)
            # 录制作业独占: 录制期间拒绝其它运动/点动/回放与第二条录制;
            # 运动在途或已有录制时也不能开始新的录制。停止只能走
            # `trajectory_record_stop` (或退出零重力)。
            if self._active_record is not None and (
                    m in MOTION_COMMANDS or m in ("stop_jog", "trajectory_record")):
                raise MotionBusyError(m)
            if self._active_jog is not None and (
                    m in MOTION_COMMANDS or m in ("stop_jog", "trajectory_record")):
                raise MotionBusyError(m)
            if m == "trajectory_record":
                if self._motion_in_flight_locked() or self._active_replay is not None:
                    raise MotionBusyError(m)
                record_control = _ActiveRecord()
                self._active_record = record_control
            # ⚠ 运动/回放/录制在途时进入零重力会把在途关节目标静默丢掉 (固件收到
            #   zero_g(on) 后离开 MOVE_J), 且 SDK 的返程守卫只查笛卡尔在途 —— 与
            #   `trajectory_record` 同一条准入, 立刻拒绝, 不排队 (issue #346)。
            if m == "zero_g_start" and (
                    self._motion_in_flight_locked()
                    or self._active_replay is not None
                    or self._active_record is not None):
                raise MotionBusyError(m)
            # 点动起步要接管在途的 1% 单击 movej: 允许在运动在途时进入, 流式前
            # 等 SDK 运动锁释放; 结局未知 (超时) 时仍拒绝。
            allow_start_during_motion = (m == "joint_jog_start"
                                         and not self._motion_unknown)
            if (m in MOTION_COMMANDS and self._motion_in_flight_locked()
                    and not supersede and not allow_start_during_motion):
                raise MotionBusyError(m)
            if m in MOTION_COMMANDS:
                # 运动命令一起步就占坑: 提交是同步的, 所以"在途"从这一刻起成立,
                # 于是同一瞬间来的第二条运动命令必然看到 (而不会两条都过审)。
                self._motion_count += 1
                if m == "trajectory_replay":
                    raw_samples = params.get("samples")
                    as_list = isinstance(raw_samples, list)
                    replay_control = _ActiveReplay(
                        len(raw_samples) if as_list else 0)
                    self._active_replay = replay_control
                if m == "joint_jog_start":
                    jog_control = _ActiveJog()
                    self._active_jog = jog_control
                if supersede:
                    # supersede 命令绕过运动互斥, 多条可以同时过审; 新旧由这里
                    # 的准入顺序定序, 不能靠随后锁外 `submit()` 的到达顺序。
                    self._motion_seq += 1
                    supersede_seq = self._motion_seq

        #: 本次运动是否以"等不到到位"收场 —— 收场时 `finally` 要把它记成结果未知。
        motion_timed_out = False
        #: 这条接管命令是否**根本没跑** (在排队时被更新的目标替换)。这种收场
        #: 不能当作"接管成功"去清掉上一条的结果未知状态 —— 臂可能还在走。
        motion_superseded = False
        #: 运动命令是否成功返回 —— 只有成功的接管才能清掉旧的"结果未知"。
        motion_succeeded = False
        try:
            if m == "activate":
                # ⚠ 激活**不占**命令执行器等网络, 见 `_activate` 的两段式说明。
                self._zeroing.release_hold(disable=True)
                return self._activate(arm, params)
            if m == "firmware_upgrade":
                # ⚠ 升级**不占**命令执行器, 也不在这里阻塞: 它返回后进程就交给
                #   ROM bootloader 了, 进度与结果只能走广播帧 (见 `_begin_upgrade`)。
                #   成功时 `_begin_upgrade` 已把 `_upgrading` 置位; 失败时这里
                #   必须放掉 pending, 让操作员改完参数能再试。
                self._zeroing.release_hold(disable=True)
                try:
                    return self._begin_upgrade(arm, params)
                finally:
                    with self._lock:
                        self._upgrade_pending = False
            # ⚠ 降能量方向的动作走**另一条**执行器: 与在途运动并行, 不排队等它结束
            # (见 `ENERGY_DOWN_COMMANDS`)。这是「急停永远可达」的落点 —— 只在准入处
            # 豁免运动互斥是不够的, 那样它仍会排在阻塞十几秒的 movej 后面。
            # ⚠ 只读的 `get_tcp` 也走自己的通道 (见 `READ_COMMANDS`): 位姿反馈不该
            # 被在途运动冻结。
            if m == "zero_stop" or m in ENERGY_DOWN_COMMANDS:
                executor = self._safety_executor
            elif supersede:
                # 接管命令必须与在途 `movej` 并行 —— 在 `_executor` 上会排在它后面。
                # latest-wins 合并由 `_LatestWinsExecutor` 负责：在途时只保留最新
                # 一条目标，不把每 120ms 的点动拍子都排到 SDK 锁上。
                executor = self._supersede_executor
            elif m in TAKEOVER_COMMANDS:
                executor = self._takeover_executor
            elif m == "trajectory_record":
                # 录制是长阻塞命令: 不能占住 `_executor`, 否则 `zero_g_stop`
                # 等普通命令要等录制结束才能执行。
                executor = self._record_executor
            elif m in READ_COMMANDS:
                executor = self._read_executor
            elif m in READBACK_COMMANDS:
                executor = self._readback_executor
            else:
                executor = self._executor
            try:
                if supersede:
                    result = executor.submit(self._run_command, arm, m, params,
                                             on_event, seq=supersede_seq).result()
                elif m in PARAM_MODEL_COMMANDS:
                    result = executor.submit(self._run_command_gated, arm, m,
                                             params, on_event).result()
                else:
                    result = executor.submit(self._run_command, arm, m, params,
                                             on_event).result()
                motion_succeeded = True
                return result
            except litearm.MotionSupersededError:
                # 排队时被更新的目标替换 —— 这条命令没有下发给臂, 也没有
                # "接管成功"可言。让调用方拿到明确的 superseded, 而不是
                # 等到 15s 超时。
                motion_superseded = True
                raise
            except (litearm.MotionTimeoutError, litearm.CartReplyLostError):
                # 超时 / `0x4E` 应答丢失 = 停止等待, **不是**叫停机械臂。臂可能还在走,
                # 交给 `_mark_motion_unknown_locked` 继续按在飞对待, 直到看见静止帧。
                # ⚠ `CartReplyLostError` 的语义就是"结局未知, 不可当失败重发"
                # (SDK errors.py E-11) —— 与超时同一条处置。
                motion_timed_out = True
                raise
            except litearm.TransportError as e:
                self._note_link_lost(arm, f"命令 {m} 失败: {type(e).__name__}: {e}")
                raise
        finally:
            if m in MOTION_COMMANDS:
                replay_done: Optional[_ActiveReplay] = None
                jog_done: Optional[_ActiveJog] = None
                with self._lock:
                    self._motion_count = max(0, self._motion_count - 1)
                    # 回放结束 (成功/取消/校验或前置条件失败/异常) 都必须清掉在途记录
                    # 并置 `done` —— 否则 `trajectory_stop` 会一直等到它自己的超时。
                    if m == "trajectory_replay" and replay_control is not None:
                        if self._active_replay is replay_control:
                            self._active_replay = None
                        replay_done = replay_control
                    if m == "joint_jog_start" and jog_control is not None:
                        if self._active_jog is jog_control:
                            self._active_jog = None
                        jog_done = jog_control
                    # ⚠ 只有这条命令所面对的仍是同一个已连接会话才记账:
                    # `disconnect()` 可能在命令阻塞期间清掉 `_arm` 与 unknown,
                    # 这里若无条件重标 unknown, `/api/health` 的 motionInFlight
                    # 会永远卡在 true (再没有轮询线程来观察静止)。
                    same_link = self._arm is arm and self._status == "connected"
                    if motion_timed_out:
                        # 被更新的接管顶掉的旧命令晚到的超时不是当前结局：
                        # 新命令仍在跑（或已成功），不能让旧超时把 unknown 标回去。
                        stale = (supersede_seq is not None
                                 and supersede_seq < self._motion_seq)
                        if same_link and not stale:
                            self._mark_motion_unknown_locked()
                    elif supersede and motion_succeeded and not motion_superseded:
                        # 接管 movej **成功**到位 (没被替换) ⇒ 旧的"结果未知"已经被这一条覆盖。
                        # 失败/被拒/被替换的接管不能清: 臂可能仍在走旧轨迹。
                        if same_link:
                            self._clear_motion_unknown_locked()
                if replay_done is not None:
                    replay_done.done.set()
                if jog_done is not None:
                    jog_done.done.set()
            if m == "trajectory_record" and record_control is not None:
                with self._lock:
                    if self._active_record is record_control:
                        self._active_record = None
                record_control.done.set()

    def _note_command(self, m: str, params: dict, value: Any,
                      exc: Optional[BaseException], *, duration_ms: float,
                      span: str, trace: Any = _TRACE_UNSET) -> None:
        """一条命令的台账 —— 成功与失败都走这里。

        ⚠ 参数**必须**经 `obs.redact.command_arguments`: 激活请求带着操作员的注册信息
        与设备 UID, 固件升级带着镜像 token。脱敏是构造性的 (见 `obs.redact` 的模块说明),
        这里的 `fields` 就是它唯一的入口。会话无关的命令 (`firmware_inspect` 等) 同样
        走这里 —— 它们的参数是**最**需要脱敏的一类。
        """
        # 排队时被更新目标替换的接管命令根本没下发给臂, 不是操作员可见的失败:
        # 滑条连发是正常操作, 每条被替换的排队目标都记 ERROR 会淹没真正的失败。
        superseded = isinstance(exc, litearm.MotionSupersededError)
        # 轨迹回放的 samples 可能有几万个点 —— 日志只记点数与倍率, 不把整条轨迹
        # 抄进 JSONL (否则失败用例也会生成一条几 MB 的记录)。
        logged_params = params
        if m == "trajectory_replay":
            samples = params.get("samples")
            logged_params = {k: v for k, v in params.items() if k != "samples"}
            if isinstance(samples, (list, tuple)):
                logged_params["sample_count"] = len(samples)
            elif "samples" in params:
                logged_params["samples"] = samples
        fields: Dict[str, Any] = {
            "method": m,
            "outcome": ("superseded" if superseded
                        else "ok" if exc is None else "error"),
            "duration_ms": round(float(duration_ms), 1),
            "span_id": span,
            "args": obs.redact_command_arguments(m, logged_params),
        }
        if exc is not None:
            fields["error_kind"] = type(exc).__name__
        else:
            fields["result"] = obs.describe_value(value)
        if exc is None:
            event = obs.COMMAND_SUCCEEDED
        elif superseded:
            event = obs.COMMAND_SUPERSEDED
        else:
            event = obs.COMMAND_FAILED
        notable = (m in obs.NOTABLE_COMMANDS) or (exc is not None and not superseded)
        if exc is None:
            body = f"命令 {m} 完成 ({fields['duration_ms']:.0f}ms)"
        elif superseded:
            body = f"命令 {m} 已被更新的目标取代: {exc}"
        else:
            body = f"命令 {m} 失败: {type(exc).__name__}: {exc}"
        # ⚠ `trace` 的默认值是哨兵而不是 `None`: "调用方明确给了没有 trace" 与
        # "调用方没表态" 是两件事 —— 后者要回落到**当前上下文**里的 trace (浏览器
        # 那条连接绑定的), 否则从 WS 来的命令会丢掉自己的 trace_id。
        obs.emit(event, body=body, fields=fields,
                 exception=None if superseded else exc,
                 severity=None if notable else "DEBUG",
                 level=None if notable else "DEBUG", span_id=span,
                 trace_id=obs.current_trace() if trace is _TRACE_UNSET else trace)

    def _replay_stop_wait_s(self) -> float:
        """`trajectory_stop` 的等待上限 (秒) —— 默认 15s, 单测可覆盖。"""
        if self._trajectory_stop_wait_s is not None:
            return float(self._trajectory_stop_wait_s)
        if TRAJECTORY_STOP_WAIT_S != _TRAJECTORY_STOP_WAIT_DEFAULT_S:
            return float(TRAJECTORY_STOP_WAIT_S)
        return float(trajectory_replay.TRAJECTORY_STOP_WAIT_S)

    def _start_follow_hold(self, arm: Arm, q: Sequence[float]) -> None:
        """回放结束后接手 joint-follow 保活 (见 `trajectory_replay.FollowHold`)。

        与引擎最后一帧同一模式、同一组增益 (kp/kd) 继续发零速度 `joint_follow`;
        停发会让固件 0.1 s 后进 fail-soft 下垂, 切 MOVE_J 又会有持位偏差。
        """
        self._stop_follow_hold()
        hold = trajectory_replay.FollowHold(
            arm, q, kp=TRAJECTORY_KP, kd=TRAJECTORY_KD,
            rate_hz=TRAJECTORY_STREAM_RATE_HZ)
        hold.start()
        with self._lock:
            self._follow_hold = hold

    def _stop_follow_hold(self) -> None:
        """停掉 follow 保持保活并等线程退出 (幂等)。调用方随后接管伺服环。"""
        with self._lock:
            hold, self._follow_hold = self._follow_hold, None
        if hold is not None:
            hold.stop()

    def _run_trajectory_replay(self, arm: Arm, p: dict,
                               on_event: Optional[Callable[[dict], None]]) -> dict:
        """`trajectory_replay`: 校验 → 前置条件 → `joint_follow` 流式回放。"""
        with self._lock:
            replay = self._active_replay
            state = self._state
        arm_n = int(getattr(arm, "n", 0) or 0)
        if arm_n <= 0:
            q_state = trajectory_replay.state_q(state)
            if q_state is not None:
                arm_n = len(q_state)
        # 校验先于任何运动/进度广播: 非法参数只抛 ValueError。
        plan = trajectory_replay.validate_trajectory_params(
            p, n_joints=arm_n)
        total = plan.total
        if replay is not None:
            with self._lock:
                if self._active_replay is replay:
                    replay.sample_total = total
                    replay.sample_index = 1
                    replay.elapsed_ms = 0
        with self._lock:
            state = self._state
            zero_g = self._zero_g_active_locked()
        trajectory_replay.check_replay_preconditions(
            state, zero_g_active=zero_g, total=total)
        # 标零保持交棒给回放: 校验都过了, 停保持流后紧跟 joint_follow 接管。
        self._zeroing.release_hold(disable=False)

        def get_state() -> Any:
            with self._lock:
                return self._state

        def on_progress(frame: dict) -> None:
            if replay is not None:
                with self._lock:
                    if self._active_replay is replay:
                        current = frame.get("current")
                        if isinstance(current, int) and not isinstance(current, bool):
                            replay.sample_index = int(current)
                        frame_total = frame.get("total")
                        if (isinstance(frame_total, int)
                                and not isinstance(frame_total, bool)):
                            replay.sample_total = int(frame_total)
                        elapsed = frame.get("elapsedMs")
                        if isinstance(elapsed, int) and not isinstance(elapsed, bool):
                            replay.elapsed_ms = int(elapsed)
            self._broadcast(frame)

        return trajectory_replay.stream_trajectory(
            arm, plan,
            stop_event=replay.cancel if replay is not None else None,
            get_state=get_state,
            on_progress=on_progress,
            clock=self._trajectory_clock,
            sleep=self._trajectory_sleep,
            on_follow_hold=lambda q: self._start_follow_hold(arm, q),
        )

    def _stop_trajectory(self) -> dict:
        """`trajectory_stop`: 置取消并等回放收尾 (不碰 SDK, 走接管通道)。"""
        with self._lock:
            replay = self._active_replay
            if replay is not None:
                last_index = int(replay.sample_index)
                last_total = int(replay.sample_total)
                last_elapsed = int(replay.elapsed_ms)
        if replay is None:
            return {"stopped": False}
        replay.cancel.set()
        wait_s = self._replay_stop_wait_s()
        if replay.done.wait(wait_s) or replay.done.is_set():
            return {"stopped": True}
        with self._lock:
            if self._active_replay is replay:
                last_index = int(replay.sample_index)
                last_total = int(replay.sample_total)
                last_elapsed = int(replay.elapsed_ms)
        raise TrajectoryReplayError(
            f"停止轨迹回放超时 ({wait_s:g}s 内回放未结束, 最后进度 "
            f"{last_index}/{last_total} @ {last_elapsed}ms) —— "
            f"回放可能仍在运行, 请使用急停或失能",
            stage="stop", sample_index=last_index,
            sample_total=last_total, elapsed_ms=last_elapsed)

    def _cancel_active_record(self) -> None:
        """通知在途录制收尾 (不阻塞)。"""
        with self._lock:
            record = self._active_record
        if record is not None:
            record.cancel.set()

    def _run_trajectory_record(self, arm: Arm, p: dict,
                               on_event: Optional[Callable[[dict], None]]) -> dict:
        """`trajectory_record`: 前置条件 → daemon 侧 100Hz 采样 (工具 `record`)。"""
        with self._lock:
            record = self._active_record
            state = self._state
            zero_g = self._zero_g_active_locked()
        if state is not None:
            if isinstance(state, dict):
                enabled_val = state.get("enabled")
                faulted = bool(state.get("faulted", False))
            else:
                enabled_val = getattr(state, "enabled", None)
                faulted = bool(getattr(state, "faulted", False))
            if enabled_val is not None and not bool(enabled_val):
                raise TrajectoryRecordError("机械臂未使能，无法录制轨迹")
            if faulted:
                raise TrajectoryRecordError("机械臂处于故障状态，无法录制轨迹")
        if not zero_g:
            raise TrajectoryRecordError("请先进入零重力拖动示教，再录制轨迹")

        stop_event = record.cancel if record is not None else threading.Event()

        def on_progress(frame: dict) -> None:
            if record is not None:
                with self._lock:
                    if self._active_record is record:
                        count = frame.get("count")
                        if isinstance(count, int) and not isinstance(count, bool):
                            record.sample_count = int(count)
                        elapsed = frame.get("elapsedMs")
                        if isinstance(elapsed, int) and not isinstance(elapsed, bool):
                            record.elapsed_ms = int(elapsed)
            self._broadcast(frame)

        return trajectory_replay.record_trajectory(
            arm,
            stop_event=stop_event,
            on_progress=on_progress,
            max_samples=trajectory_replay.TRAJECTORY_MAX_SAMPLES,
            clock=self._record_clock,
            sleep=self._record_sleep,
        )

    def _cancel_active_jog(self, *, abort: bool = False) -> None:
        with self._lock:
            jog = self._active_jog
        if jog is None:
            return
        if abort:
            jog.abort.set()
        jog.cancel.set()

    def _stop_joint_jog(self) -> dict:
        """`joint_jog_stop`: 置取消并等流式收尾 (不碰 SDK, 走接管通道)。"""
        with self._lock:
            jog = self._active_jog
        if jog is None:
            return {"stopped": False}
        jog.cancel.set()
        wait_s = joint_jog.JOG_STOP_WAIT_S
        if jog.done.wait(wait_s) or jog.done.is_set():
            return {"stopped": True}
        raise JointJogError(
            f"停止关节点动超时 ({wait_s:g}s 内未结束) —— 请使用急停或失能")

    def _run_joint_jog(self, arm: Arm, p: dict) -> dict:
        """`joint_jog_start`: 100Hz joint_follow 流, 松开/到限位后转入 FollowHold。"""
        with self._lock:
            jog = self._active_jog
            state = self._state
            zero_g = self._zero_g_active_locked()
        arm_n = int(getattr(arm, "n", 0) or 0)
        if arm_n <= 0:
            q_state = trajectory_replay.state_q(state)
            if q_state is not None:
                arm_n = len(q_state)
        joint, sign, speed = joint_jog.validate_params(p, n_joints=arm_n)
        joint_jog.check_preconditions(state, zero_g_active=zero_g)

        def cancelled() -> bool:
            return jog is not None and (jog.cancel.is_set() or jog.abort.is_set())

        def none_result() -> dict:
            return {"frames": 0, "elapsedMs": 0, "limited": False}

        try:
            lock = joint_jog.acquire_motion_lock(arm, cancelled)
        except joint_jog.Cancelled:
            return none_result()
        try:
            with self._lock:
                state = self._state
                zero_g = self._zero_g_active_locked()
                unknown = self._motion_unknown
            if unknown:
                raise MotionBusyError("joint_jog_start")
            joint_jog.check_preconditions(state, zero_g_active=zero_g)
            q0 = trajectory_replay.state_q(state)
            if q0 is None or len(q0) != arm_n:
                raise JointJogError("读不到当前关节角，无法开始点动")
            limits = joint_jog.read_joint_limits(arm, joint)
        finally:
            if lock is not None:
                lock.release()
        q_min, q_max = limits if limits is not None else (None, None)
        if joint_jog.at_limit(q0, joint, sign, q_min, q_max):
            return {"frames": 0, "elapsedMs": 0, "limited": True}
        if cancelled():
            return none_result()

        self._zeroing.release_hold(disable=False)
        self._stop_follow_hold()

        def get_state() -> Any:
            with self._lock:
                return self._state

        clock = self._trajectory_clock or time.monotonic
        try:
            stats = joint_jog.stream_joint_jog(
                arm, q0, joint=joint, sign=sign, speed=speed,
                q_min=q_min, q_max=q_max,
                stop_event=jog.cancel if jog is not None else None,
                get_state=get_state, clock=clock,
                sleep=self._trajectory_sleep,
            )
        except joint_jog.Cancelled:
            return none_result()
        except Exception as exc:  # noqa: BLE001 - 统一转成可读的点动错误
            raise joint_jog.wrap_stream_error(exc)
        aborted = jog is not None and jog.abort.is_set()
        if not aborted and joint_jog.state_allows_hold(get_state()):
            try:
                self._start_follow_hold(arm, stats["q"])
            except Exception:  # noqa: BLE001 - 保活失败不掩盖已完成的停止
                log.warning("点动结束后启动 follow 保活失败", exc_info=True)
        return {"frames": stats["frames"], "elapsedMs": stats["elapsedMs"],
                "limited": stats["limited"]}

    def _stop_trajectory_record(self) -> dict:
        """`trajectory_record_stop`: 置取消并等录制收尾 (不碰 SDK, 走接管通道)。"""
        with self._lock:
            record = self._active_record
            count = int(record.sample_count) if record is not None else 0
            elapsed = int(record.elapsed_ms) if record is not None else 0
        if record is None:
            return {"stopped": False}
        record.cancel.set()
        wait_s = self._replay_stop_wait_s()
        if record.done.wait(wait_s) or record.done.is_set():
            return {"stopped": True}
        with self._lock:
            if self._active_record is record:
                count = int(record.sample_count)
                elapsed = int(record.elapsed_ms)
        raise TrajectoryRecordError(
            f"停止轨迹录制超时 ({wait_s:g}s 内录制未结束, 已录 {count} 点 @ "
            f"{elapsed}ms) —— 录制可能仍在运行, 请使用急停或失能")

    def _run_energy_down(self, arm: Arm, m: str,
                         on_event: Optional[Callable[[dict], None]]) -> None:
        """失能/急停的共用路径 (#324): 先发降能量命令, 再尽力收尾零重力会话。

        固件的 `disable`/`emergency_stop` 绕过 SDK 零重力守卫 (`guarded=False`),
        但 SDK 的保活线程不会自己停, `_zg_active` 仍为真 —— 后续 `enable`/
        `clear_faults`/`reset` 都会被 `ZeroGActiveError` 拦住。故降能量命令之后
        尽力 `zero_g_stop()` 并清会话零重力记录; 清理失败只告警, 不掩盖降能量
        命令的结果/异常。`_note_zero_g` 自带 `self._lock`, 可在 `_safety_executor`
        线程上安全调用。
        """
        # 标零会持续发 MIT 帧: 先置取消，让标零线程在下一拍收手；降能量命令
        # 仍然立即下发，不等待标零线程退出（急停永远可达）。
        self._zeroing.request_stop()
        self._cancel_active_jog(abort=True)
        ok = False
        try:
            if m == "disable":
                arm.disable()
            else:
                arm.emergency_stop()
            ok = True
        finally:
            if ok:
                self._note_enabled_hint(False)
            try:
                self._cancel_active_record()
            except Exception:  # noqa: BLE001 - 清理失败不能掩盖降能量结果
                log.warning("命令 %s 后取消在途录制失败", m, exc_info=True)
            try:
                arm.zero_g_stop()
            except Exception:  # noqa: BLE001 - 清理失败不能掩盖降能量结果
                log.warning("命令 %s 后停止零重力保活失败", m, exc_info=True)
            self._note_zero_g(False, on_event)
            try:
                # 空闲的标零保持会话也要收掉 (停 MIT 流、恢复软限、清 holding);
                # 作业线程仍在跑时只置停, 由它自己收尾。
                self._zeroing.abort_holding()
            except Exception:  # noqa: BLE001 - 清理失败不能掩盖降能量结果
                log.warning("命令 %s 后结束标零保持失败", m, exc_info=True)

    # ------------------------------------------------------------------
    # Parameter tuning (catalog / snapshot / HYY import / model)
    # ------------------------------------------------------------------
    def _note_enabled_hint(self, enabled: bool) -> None:
        with self._lock:
            self._arm_enabled_hint = bool(enabled)
            self._arm_enabled_hint_at = time.monotonic()

    def _require_disabled(self, cmd: int, what: str) -> None:
        """Refuse a flash/model operation while the arm is known to be enabled.

        The firmware enforces the same gate (``ERR{cmd,0x04}``); checking here
        first keeps the refusal readable and avoids sending model frames that
        would only be rejected at commit time.  When the state is unknown the
        command goes through and the firmware remains the backstop.
        """
        with self._lock:
            hint = self._arm_enabled_hint
            state = self._state
        enabled = hint if hint is not None else bool(
            state is not None and getattr(state, "enabled", False))
        if enabled:
            raise litearm.CommandRejectedError(
                f"{what} 需要失能态 (请先失能机械臂)", cmd=cmd, code=0x04)

    @staticmethod
    def _raise_tuning_validation(err: Dict[str, Any]) -> None:
        raise TuningError(
            "validation",
            tuning_catalog.format_validation_error(err, "zh"),
            message_en=tuning_catalog.format_validation_error(err, "en"),
            detail={"error": err},
        )

    @staticmethod
    def _restrict_supported(merged: Dict[str, Any], base: Dict[str, Any]) -> Dict[str, Any]:
        """Drop overlay values the board does not support / the bench cannot read."""
        sup_vec = set((base.get("supported") or {}).get("vec", []))
        sup_scalar = set((base.get("supported") or {}).get("scalar", []))
        n = sum(1 for row in base["joints"] if row.get("kp") is not None)
        for j in range(tuning_catalog.NUM_JOINTS):
            if j >= n:
                merged["joints"][j] = dict(base["joints"][j])
                continue
            for p in tuning_catalog.JOINT_PARAMS:
                if p["kind"] == "vec" and p["item"] not in sup_vec:
                    merged["joints"][j][p["key"]] = base["joints"][j].get(p["key"])
        for gp in tuning_catalog.GLOBAL_PARAMS:
            if gp["item"] not in sup_scalar:
                if gp["key"] in base["global"]:
                    merged["global"][gp["key"]] = base["global"][gp["key"]]
                else:
                    merged["global"].pop(gp["key"], None)
        return merged

    def _tuning_snapshot(self, arm: Arm) -> Dict[str, Any]:
        snap = tuning_io.read_snapshot(arm)
        motion = tuning_io.read_motion(arm)
        model_supported = tuning_model.probe(arm)
        return {
            "joints": snap["joints"],
            "global": snap["global"],
            "supported": snap["supported"],
            "readableJoints": tuning_io.n_readable(arm),
            "motion": motion,
            "modelSupported": bool(model_supported),
        }

    def _tuning_preset_preview(self, arm: Arm, p: dict) -> Dict[str, Any]:
        content, name, path = _tuning_file_source(p)
        overlay = (tuning_io.load_preset_text(content) if content is not None
                   else tuning_io.load_preset(path))
        base = tuning_io.read_snapshot(arm)
        merged = self._restrict_supported(
            tuning_catalog.merge_snapshot(base, overlay), base)
        diffs = [{"label": lab, "old": old, "new": new}
                 for lab, old, new in tuning_catalog.diff_snapshots(base, merged)]
        return {"path": path, "name": name,
                "snapshot": merged, "diffs": diffs}

    def _tuning_apply_snapshot(self, arm: Arm, p: dict) -> Dict[str, Any]:
        try:
            overlay = tuning_catalog.normalize_snapshot(p.get("snapshot"))
        except tuning_catalog.SnapshotError as e:
            raise TuningError(
                "preset_invalid",
                tuning_catalog.snapshot_error_message(e, "zh"),
                message_en=tuning_catalog.snapshot_error_message(e, "en"),
                detail={"error": e.code},
            ) from e
        base = tuning_io.read_snapshot(arm)
        merged = self._restrict_supported(
            tuning_catalog.merge_snapshot(base, overlay), base)
        n = tuning_io.n_readable(arm)
        with self._lock:
            state = self._state
        for j in range(n):
            row = merged["joints"][j]
            rel = tuning_catalog.check_joint_limits_relation(row)
            if rel:
                self._raise_tuning_validation(rel)
            base_row = base["joints"][j]
            limits_changed = (tuning_catalog.same_leaf("J.q_min", row.get("q_min"), base_row.get("q_min")) is False
                              or tuning_catalog.same_leaf("J.q_max", row.get("q_max"), base_row.get("q_max")) is False)
            if limits_changed and row.get("q_min") is not None and row.get("q_max") is not None:
                if state is None or not getattr(state, "joints", None) or j >= len(state.joints):
                    raise TuningError(
                        "state_unknown",
                        "拿不到当前关节角，无法校验新限位是否包含当前 q — 等一帧状态再试",
                        message_en="Current joint angles are unavailable, so the new limits "
                                   "cannot be checked against q — wait for a state frame and retry",
                        detail={"joint": j + 1},
                    )
                q = float(state.joints[j].q)
                qmin, qmax = float(row["q_min"]), float(row["q_max"])
                if not (qmin <= q <= qmax):
                    raise TuningError(
                        "limits_exclude_q",
                        f"J{j + 1} 当前 q={q:.4f} rad 不在新限位 [{qmin:.4f}, {qmax:.4f}] 内"
                        " — 拒绝下发 (防即时 POS_VIOL/FAULT)",
                        message_en=f"J{j + 1} current q={q:.4f} rad is outside the new limits "
                                   f"[{qmin:.4f}, {qmax:.4f}] — refused (would trigger POS_VIOL/FAULT)",
                        detail={"joint": j + 1, "q": q, "q_min": qmin, "q_max": qmax},
                    )

        flash_save = bool(p.get("flashSave"))
        if flash_save:
            self._require_disabled(0x25, "固化 Flash")

        ops: List[Dict[str, Any]] = []
        for j in range(n):
            row, base_row = merged["joints"][j], base["joints"][j]
            if row.get("kp") is None:
                continue
            if any(not tuning_catalog.same_leaf(f"J.{k}", row.get(k), base_row.get(k))
                   for k in ("kp", "kd", "tau_max")):
                vals = (float(row["kp"]), float(row["kd"]), float(row["tau_max"]))
                ops.append({
                    "cells": [(k, j, float(row[k])) for k in ("kp", "kd", "tau_max")],
                    "run": lambda arm, jj=j, vv=vals: tuning_io.set_joint_param(arm, jj, *vv),
                })
            if any(not tuning_catalog.same_leaf(f"J.{k}", row.get(k), base_row.get(k))
                   for k in ("q_min", "q_max")):
                vals = (float(row["q_min"]), float(row["q_max"]))
                ops.append({
                    "cells": [(k, j, float(row[k])) for k in ("q_min", "q_max")],
                    "run": lambda arm, jj=j, vv=vals: tuning_io.set_joint_limits(arm, jj, *vv),
                })
        sup_vec = set((base.get("supported") or {}).get("vec", []))
        for param in tuning_catalog.JOINT_PARAMS:
            if param["kind"] != "vec" or param["item"] not in sup_vec:
                continue
            key, item = param["key"], int(param["item"])
            changed = any(
                not tuning_catalog.same_leaf(f"J.{key}", merged["joints"][j].get(key),
                                              base["joints"][j].get(key))
                for j in range(n)
            )
            if not changed:
                continue
            vals = []
            for j in range(tuning_catalog.NUM_JOINTS):
                v = merged["joints"][j].get(key)
                if v is None:
                    v = base["joints"][j].get(key)
                vals.append(float(v if v is not None else 0.0))
            cells = [(key, j, float(merged["joints"][j][key]))
                     for j in range(n) if merged["joints"][j].get(key) is not None]
            ops.append({
                "cells": cells,
                "run": lambda arm, it=item, vv=vals: tuning_io.set_ff_vec(arm, it, vv),
            })

        sup_scalar = set((base.get("supported") or {}).get("scalar", []))
        g_changed: Dict[str, Any] = {}
        for gp in tuning_catalog.GLOBAL_PARAMS:
            key = gp["key"]
            if gp["item"] not in sup_scalar:
                continue
            ov = merged["global"].get(key)
            bv = base["global"].get(key)
            if ov is None:
                continue
            if gp["isArray"]:
                if bv is None or any(
                        not tuning_catalog.same_leaf(f"global.{key}", ov[k], bv[k])
                        for k in range(len(ov))):
                    g_changed[key] = [float(x) for x in ov]
            elif gp["model"]:
                if bv is None or int(ov) != int(bv):
                    g_changed[key] = int(ov)
            else:
                if bv is None or not tuning_catalog.same_leaf(f"global.{key}", ov, bv):
                    g_changed[key] = float(ov)
        if (merged["global"].get("ff_mask") is not None
                and (base["global"].get("ff_mask") is None
                     or int(merged["global"]["ff_mask"]) != int(base["global"]["ff_mask"]))):
            g_changed["ff_mask"] = int(merged["global"]["ff_mask"])

        rowres = tuning_io.run_ops(arm, ops)
        globalres: Dict[str, Any] = {"ok": {}, "fail": {}, "mask": None}
        if g_changed:
            globalres = tuning_io.send_global(arm, g_changed)
        all_ok = (not rowres["fail"] and not globalres["fail"]
                  and (globalres["mask"] is None or bool(globalres["mask"]["ok"])))
        save = None
        if flash_save and all_ok:
            ok, code = tuning_io.save_params(arm)
            save = {"ok": bool(ok), "code": code}
        return {
            "joints": {
                "ok": [{"key": k, "joint": j, "value": v}
                       for (k, j), v in rowres["ok"].items()],
                "fail": [{"key": k, "joint": j, "code": c}
                         for (k, j), c in rowres["fail"].items()],
            },
            "global": globalres,
            "save": save,
            "saveRequested": flash_save,
        }

    def _tuning_export(self, arm: Arm) -> Dict[str, Any]:
        snap = tuning_io.read_snapshot(arm)
        return {"yaml": tuning_io.dump_snapshot(snap),
                "filename": "litearm_params.yaml"}

    def _hyy_prepare(self, arm: Arm, p: dict
                     ) -> Tuple[Any, dict, dict, dict, Optional[dict], List[str], str, str]:
        content, name, path = _tuning_file_source(p)
        if not tuning_model.probe(arm):
            raise TuningError(
                "model_unsupported",
                "本固件的动力学模型是编译期常量, 没有在线导入能力 (0x34 不可用) —— 请升级固件",
                message_en="This firmware's dynamics model is compile-time constants and has "
                           "no online import (0x34 unavailable) — update the firmware",
            )
        try:
            cfg = (tuning_hyy.parse_hyy_text(content) if content is not None
                   else tuning_hyy.parse_hyy_config(path))
        except tuning_hyy.HyyConfigError as e:
            raise TuningError(e.code, str(e), message_en=e.message_en,
                              detail=e.params) from e
        base = tuning_io.read_snapshot(arm)
        model_base = tuning_model.read_model_safe(arm)
        try:
            snap, model, notes = tuning_hyy.to_snapshot(cfg, base)
        except tuning_hyy.HyyConfigError as e:
            raise TuningError(e.code, str(e), message_en=e.message_en,
                              detail=e.params) from e
        errs = tuning_model.validate_model(model)
        if errs:
            zh = "; ".join(tuning_model.format_model_error(e, "zh") for e in errs)
            en = "; ".join(tuning_model.format_model_error(e, "en") for e in errs)
            raise TuningError(
                "model_invalid",
                f"模型参数非法: {zh}",
                message_en=f"Invalid model values: {en}",
                detail={"errors": errs},
            )
        return cfg, snap, model, base, model_base, notes, path, name

    def _tuning_hyy_preview(self, arm: Arm, p: dict) -> Dict[str, Any]:
        cfg, snap, model, base, model_base, notes, path, name = self._hyy_prepare(arm, p)
        friction_diffs = [
            {"label": lab, "old": old, "new": new}
            for lab, old, new in tuning_catalog.diff_snapshots(base, snap)
            if lab.startswith("J")
        ]
        model_diffs = tuning_model.model_diff(model_base, model)
        asym = [x.wire() for x in tuning_hyy.friction_asymmetry(cfg)]
        unmapped = [{"path": k, "reason": r}
                    for k, r in tuning_hyy.unmapped_report(cfg)]
        return {
            "path": path,
            "name": name,
            "sha256_16": cfg.sha256_16,
            "version": cfg.version,
            "serial": cfg.serial,
            "description": cfg.description,
            "snapshot": snap,
            "model": model,
            "frictionDiffs": friction_diffs,
            "modelDiffs": model_diffs,
            "unmapped": unmapped,
            "asymmetry": asym,
            "suspicious": [x for x in asym if x["suspicious"]],
            "notes": notes,
        }

    def _tuning_hyy_apply(self, arm: Arm, p: dict) -> Dict[str, Any]:
        cfg, snap, model, base, model_base, notes, _path, _name = self._hyy_prepare(arm, p)
        suspicious = [x.wire() for x in tuning_hyy.suspicious_joints(cfg)]
        if suspicious and p.get("confirmAsymmetry") is not True:
            raise TuningError(
                "asymmetry_unacknowledged",
                f"检测到 {len(suspicious)} 个关节正反库仑摩擦严重不对称 — 需明确确认后才能导入",
                message_en=f"{len(suspicious)} joint(s) have strongly asymmetric forward/reverse "
                           "Coulomb friction — explicit confirmation is required before import",
                detail={"suspicious": suspicious},
            )
        self._require_disabled(0x32, "模型提交")

        ops: List[Dict[str, Any]] = []
        for key in ("friction_v", "friction_fc0", "friction_fc1"):
            item = tuning_catalog.JOINT_VEC_ITEM_BY_KEY[key]
            vals = []
            for j in range(tuning_catalog.NUM_JOINTS):
                v = snap["joints"][j].get(key)
                if v is None:
                    v = base["joints"][j].get(key)
                vals.append(float(v if v is not None else 0.0))
            cells = [(key, j, float(snap["joints"][j][key]))
                     for j in range(tuning_catalog.NUM_JOINTS)
                     if snap["joints"][j].get(key) is not None]
            ops.append({
                "cells": cells,
                "run": lambda arm, it=item, vv=vals: tuning_io.set_ff_vec(arm, it, vv),
            })
        frow = tuning_io.run_ops(arm, ops)
        result: Dict[str, Any] = {
            "friction": {
                "ok": [{"key": k, "joint": j, "value": v}
                       for (k, j), v in frow["ok"].items()],
                "fail": [{"key": k, "joint": j, "code": c}
                         for (k, j), c in frow["fail"].items()],
            },
            "model": None,
            "readbackDiffs": [],
            "save": None,
            "saveRequested": bool(p.get("flashSave")),
            "modelNow": None,
            "sha256_16": cfg.sha256_16,
        }
        if frow["fail"]:
            result["aborted"] = {"stage": "friction"}
            result["modelNow"] = tuning_model.read_model_safe(arm)
            return result

        mres = tuning_model.send_model(arm, model, tuning_model.MASK_WRITTEN)
        frames = [{"kind": kind, "index": idx, "ok": ok, "code": code}
                  for (kind, idx), (ok, code) in mres["frames"].items()]
        result["model"] = {
            "frames": frames,
            "commit": {"ok": bool(mres["commit"][0]), "code": mres["commit"][1]},
            "aborted": mres["aborted"],
        }
        commit_ok = bool(mres["commit"][0]) and mres["aborted"] is None
        diffs: List[Dict[str, Any]] = []
        if commit_ok:
            try:
                diffs = tuning_model.readback_compare(
                    arm, model, tuning_model.MASK_WRITTEN)
            except Exception as e:  # noqa: BLE001
                diffs = [{"label": "readback_failed", "want": None, "got": str(e)}]
        result["readbackDiffs"] = diffs
        if p.get("flashSave") and commit_ok and not diffs:
            ok, code = tuning_io.save_params(arm)
            result["save"] = {"ok": bool(ok), "code": code}
        result["modelNow"] = tuning_model.read_model_safe(arm)
        return result

    def _run_command_gated(self, arm: Arm, m: str, p: dict,
                           on_event: Optional[Callable[[dict], None]]) -> Any:
        with self._param_gate:
            return self._run_command(arm, m, p, on_event)

    def _run_command(self, arm: Arm, m: str, p: dict,
                     on_event: Optional[Callable[[dict], None]]) -> Any:
        """在命令执行器线程上跑一条 SDK 调用 (串行域内)。"""
        if m in FLASH_STALL_COMMANDS:
            # ⚠ 派发**之前**也落一次让路窗口 (见 `FLASH_STALL_GRACE_S`): 擦写可能在命令
            # 还在途中就开始了, 而这一条命令本身可能一直不返回。
            self._note_flash_stall()
        if m not in FOLLOW_HOLD_KEEP_COMMANDS and m != "joint_jog_start":
            # 回放后的 joint-follow 保活在跑: 先停掉再下发, 否则两个写者会同时驱动
            # 伺服环 (运动/零重力/失能等命令本身就会结束 joint_follow 会话)。
            # 点动由自己在校验通过、真正开始流式前才接手伺服环。
            self._stop_follow_hold()
        if (self._zeroing.busy() and m not in ZEROING_COMMANDS
                and m not in ENERGY_DOWN_COMMANDS):
            # 已经通过准入、排在 `_executor` 里的命令也要在真正执行前复核一次:
            # 标零作业可能刚好在这条命令排队期间启动。
            raise MotionBusyError(m)
        if (self._zeroing.limits_fault()
                and m in ZEROING_LIMITS_FAULT_BLOCKED_COMMANDS):
            raise self._zeroing.limits_error()
        if (self._zeroing.holding() and m not in ZEROING_COMMANDS
                and m not in ENERGY_DOWN_COMMANDS
                and m not in ZEROING_HOLD_KEEP_COMMANDS
                and m not in ZEROING_HOLD_HANDOFF_COMMANDS):
            if m == "enable":
                # 保持中的机械臂本就处于使能态; 状态帧报未使能 (掉使能/故障后)
                # 才释放保持并照常下发 enable。
                with self._lock:
                    doc = self._state_dict
                if doc is not None and doc.get("enabled"):
                    return None
                self._zeroing.release_hold(disable=False)
            else:
                # 需要失能态的参数写入/升级/授权等: 结束保持并释放整臂后再执行。
                self._zeroing.release_hold(disable=True)
        try:
            if m == "trajectory_replay":
                # 流式回放: 100Hz joint_follow (无逐点到位门限), 自带接近/保持。
                return self._run_trajectory_replay(arm, p, on_event)
            if m == "joint_jog_start":
                return self._run_joint_jog(arm, p)
            if m == "joint_jog_stop":
                return self._stop_joint_jog()
            if m == "trajectory_stop":
                # 不碰 SDK: 只置取消事件并等回放线程收尾。
                return self._stop_trajectory()
            if m == "trajectory_record":
                return self._run_trajectory_record(arm, p, on_event)
            if m == "trajectory_record_stop":
                return self._stop_trajectory_record()
            if m == "zero_auto":
                return self._zeroing.start_auto(p.get("axes"), p.get("v_seek"))
            if m == "zero_manual_start":
                return self._zeroing.start_manual(p.get("axis"), p.get("v_seek"))
            if m == "zero_jog":
                return self._zeroing.jog(p.get("direction", 0))
            if m == "zero_manual_write":
                return self._zeroing.manual_write()
            if m == "zero_manual_cancel":
                return self._zeroing.manual_cancel()
            if m == "zero_home":
                return self._zeroing.home(p.get("v_seek"))
            if m == "zero_stop":
                return self._zeroing.stop()
            if m == "enable":
                arm.enable()
                self._note_enabled_hint(True)
                return None
            if m in ENERGY_DOWN_COMMANDS:
                self._run_energy_down(arm, m, on_event)
                return None
            if m == "clear_faults":
                arm.clear_faults()
                with self._lock:
                    self._forget_fault_detail_locked()
                return None
            if m == "reset":
                arm.reset()
                with self._lock:
                    self._forget_fault_detail_locked()
                return None
            if m == "home":
                # 固件回零速度固定 0.10 rad/s，15s 只够 1.5 rad；按行程给足等待，
                # 否则从折叠姿态回零会被误报成超时（臂其实还在走）。
                with self._lock:
                    state = self._state
                self._zeroing.release_hold(disable=False)
                return _state_result(arm.home(timeout=_home_timeout_s(state)))
            if m == "movej":
                q = _q(p)
                speed = _speed(p)
                with _sdk_motion_lock(arm):
                    self._zeroing.release_hold(disable=False)
                    with self._lock:
                        state = self._state
                    budget = joint_move_timeout_s(
                        getattr(arm, "move_timeout", None), q,
                        getattr(state, "q", None) if state is not None else None,
                        speed)
                    return _state_result(_call_with_move_timeout(
                        arm, budget, lambda: arm.movej(q, speed)))
            if m == "movej_sync":
                # 同步 PTP: 全关节由同一条路径标量驱动, 同一拍到达。用于回零/就绪姿态。
                # 低速/大行程可能超过 SDK 默认 15s: 按行程与倍率临时抬高等待预算。
                q = _q(p)
                speed = _speed(p)
                with _sdk_motion_lock(arm):
                    self._zeroing.release_hold(disable=False)
                    with self._lock:
                        state = self._state
                    budget = joint_move_timeout_s(
                        getattr(arm, "move_timeout", None), q,
                        getattr(state, "q", None) if state is not None else None,
                        speed)
                    return _state_result(_call_with_move_timeout(
                        arm, budget, lambda: arm.movej_sync(q, speed)))
            if m == "movel":
                # 位姿统一用 SDK 原生的 6 元组 `[x, y, z, rx, ry, rz]` (计划 3.4)。
                # ⚠ 整条 `move_l` 持 `_tcp_gate`: 它收尾时的 `_tcp_reached` 会调
                # `get_tcp`, 不能与只读通道的位姿轮询并发 (见 `_tcp_gate`)。
                pose = _pose(p)
                speed = _speed(p)
                with self._tcp_gate:
                    self._zeroing.release_hold(disable=False)
                    return statemap.jsonable(arm.move_l(pose, speed))
            if m == "move_path":
                # 多路点同样由固件规划；SDK 在收尾时也会读 TCP，故共用 `_tcp_gate`。
                # ⚠ SDK 的 `Arm.move_path` 用 `arm.move_timeout` (默认 15s) 同时当
                # `0x4E` 应答等待与 `_wait_settled` 停稳等待; 32 路点 / 50% 速度
                # 可以超过 15s, 固定值会把正常运动误报成 `MotionTimeoutError`。
                # 临时把 `move_timeout` 抬到 `MOVE_PATH_TIMEOUT_MIN_S`, 在 finally
                # 恢复原值 (异常路径也恢复)。
                # 线程安全: 正向运动在 SDK 侧由 `_motion_serial` 串行 (move_path /
                # movej / move_l / home 都持它), daemon 侧普通命令也串行在
                # `_executor`; 并行的 `estop`/`disable` 不读 `move_timeout`,
                # `get_tcp` 读路径也不读。故不会与另一条运动交错读写这个属性。
                # ⚠ SDK 文档提示 `_CartPending` 的吸收额度是建链时对 move_timeout
                # 的快照, 调大它会让"等待窗 > 吸收窗" (仅迟到应答的边缘风险);
                # 恢复后即回到原状, 且比误报超时/结果未知更可接受。
                poses = _poses(p)
                speed = _speed(p)
                with self._tcp_gate, _sdk_motion_lock(arm):
                    self._zeroing.release_hold(disable=False)
                    budget = _move_path_timeout_s(
                        getattr(arm, "move_timeout", None))
                    return statemap.jsonable(_call_with_move_timeout(
                        arm, budget, lambda: arm.move_path(poses, speed)))
            if m == "stop_jog":
                # 受控停止：目标 = 拿到 SDK 运动锁之后的当前关节角。固件收到新的
                # movej 会先作废在途笛卡尔规划，再从当前状态收口。
                # ⚠ 必须在锁内采样 q：在途 movej 持 `_motion_serial` 直到到位，
                # 锁外先读到的 `_state` 是按下瞬间的旧值，等锁再发 movej 会把臂
                # 拉回旧姿态（回弹）；锁内采样才能停在臂真正停下的位置。
                with _sdk_motion_lock(arm):
                    with self._lock:
                        state = self._state
                    q = None if state is None else list(getattr(state, "q", []) or [])
                    if not q:
                        raise ValueError("尚未收到状态帧 —— 无法确定点动停止目标")
                    if len(q) != int(getattr(arm, "n", len(q))):
                        raise ValueError(
                            f"停止目标关节数 {len(q)} 与当前会话 {arm.n} 不一致")
                    # 没给速度时用 0.5：这是"停住"，不是一条新轨迹，别用默认 1.0 猛停。
                    speed = _speed(p) if p.get("speed") is not None else 0.5
                    self._zeroing.release_hold(disable=False)
                    arm.movej([float(v) for v in q], speed)
                return None
            if m == "set_speed":
                arm.set_speed(_percent(p))
                return int(p["percent"])
            if m == "get_tcp":
                # ⚠ 2.0 起读一帧的 getter 返回 `Msg` 信封, 读值要 `.value`
                # (这里**不进** `_state_result`: 位姿就是位姿, 与状态帧无关)。
                # 与 `move_l` 共用互斥闸: 两条同名命令并发时线上无法配对。
                with self._tcp_gate:
                    return statemap.jsonable(arm.get_tcp().value)
            if m == "ik":
                # 逆解恒为**模型 7 轴** (固件 KIN_N=7), 与关节数解耦 ⇒ 原样回。
                return statemap.jsonable(arm.ik(_pose(p)))
            if m == "zero_g_start":
                self._zeroing.release_hold(disable=False)
                arm.zero_g_start()
                self._note_zero_g(True, on_event)
                return None
            if m == "zero_g_stop":
                # 退出零重力即结束本轮录制: 先通知录制线程收尾, 再退出拖动。
                self._cancel_active_record()
                try:
                    exit_zero_g_and_hold(arm)
                finally:
                    # 退出帧已发出/退出失败后 SDK 都不再认为处于零重力中;
                    # 即便补 hold 的 movej 抛错, 也不能让会话继续声称零重力。
                    self._note_zero_g(False, on_event)
                return None
            if m == "get_joint_params":
                # ⚠ SDK 的 `all_joint_params()` 是 **N 次往返的聚合** (每轴一发一收),
                # 在本执行器线程上串行, 不会与别的 SDK 调用交错。
                return [_joint_param_dict(jp) for jp in arm.params.all_joint_params()]
            if m == "set_joint_param":
                idx = _idx(p)
                vals = {k: _num(p, k) for k in ("kp", "kd", "tau_max")}
                for k, v in vals.items():
                    err = tuning_catalog.check_joint(
                        tuning_catalog.JOINT_BY_KEY[k], v, joint_idx=idx)
                    if err:
                        self._raise_tuning_validation(err)
                arm.params.set_joint_param(idx, vals["kp"], vals["kd"], vals["tau_max"])
                return None
            if m == "set_joint_limits":
                idx = _idx(p)
                q_min, q_max = _num(p, "q_min"), _num(p, "q_max")
                for k, v in (("q_min", q_min), ("q_max", q_max)):
                    err = tuning_catalog.check_joint(
                        tuning_catalog.JOINT_BY_KEY[k], v, joint_idx=idx)
                    if err:
                        self._raise_tuning_validation(err)
                rel = tuning_catalog.check_joint_limits_relation(
                    {"q_min": q_min, "q_max": q_max})
                if rel:
                    self._raise_tuning_validation(rel)
                with self._lock:
                    state = self._state
                if (state is not None and getattr(state, "joints", None)
                        and idx < len(state.joints)):
                    q = float(state.joints[idx].q)
                    if not (q_min <= q <= q_max):
                        raise TuningError(
                            "limits_exclude_q",
                            f"J{idx + 1} 当前 q={q:.4f} rad 不在新限位 [{q_min:.4f}, {q_max:.4f}] 内"
                            " — 拒绝下发 (防即时 POS_VIOL/FAULT)",
                            message_en=f"J{idx + 1} current q={q:.4f} rad is outside the new "
                                       f"limits [{q_min:.4f}, {q_max:.4f}] — refused "
                                       "(would trigger POS_VIOL/FAULT)",
                            detail={"joint": idx + 1, "q": q, "q_min": q_min, "q_max": q_max},
                        )
                arm.params.set_joint_limits(idx, q_min, q_max)
                return None
            if m == "get_joint_motion":
                idx = _idx(p)
                mt = arm.params.get_joint_motion(idx).value
                return {
                    "idx": int(idx),
                    "speed_limit": float(mt.speed_limit),
                    "vel_max": float(mt.vel_max),
                    "acc_max": float(mt.acc_max),
                    "jerk": float(mt.jerk),
                }
            if m == "set_joint_motion":
                idx = _idx(p)
                vals = {k: _num(p, k)
                        for k in ("speed_limit", "vel_max", "acc_max", "jerk")}
                err = tuning_catalog.check_motion(idx, vals)
                if err:
                    self._raise_tuning_validation(err)
                arm.params.set_joint_motion(
                    idx, vals["speed_limit"], vals["vel_max"],
                    vals["acc_max"], vals["jerk"])
                return None
            if m == "save_params":
                # 固件要求失能态才允许擦写 flash; 这里**不代劳** `disable()` —— 替调用方
                # 决定"什么时候可以下电"是安全决策, 该由界面/操作员来做。
                # 释放保持时才发现的软限位恢复未确认也要在实际保存前拦下。
                if self._zeroing.limits_fault():
                    raise self._zeroing.limits_error()
                self._require_disabled(0x25, "固化 Flash")
                arm.save_params()
                return None
            if m == "reset_factory_params":
                # 同上: 固件要求失能态 (擦写窗口 CPU 停顿, 电机不能无监督保持使能)。
                self._require_disabled(0x36, "恢复出厂")
                arm.params.reset_factory()
                return None
            if m == "tuning_snapshot":
                return self._tuning_snapshot(arm)
            if m == "get_ff_mask":
                return int(arm.get_ff_mask(timeout=1.0)) & tuning_catalog.FF_ALL_MASK
            if m == "set_ff_mask":
                mask = _int(p, "mask")
                if not 0 <= mask <= tuning_catalog.FF_ALL_MASK:
                    raise TuningError(
                        "validation",
                        f"ff_mask={mask} 超出范围 [0, {tuning_catalog.FF_ALL_MASK}]",
                        message_en=f"ff_mask={mask} is out of range "
                                   f"[0, {tuning_catalog.FF_ALL_MASK}]",
                    )
                arm.set_ff_mask(mask)
                return None
            if m == "set_ff_vec":
                item = _int(p, "item")
                values = _vector(p.get("values"), 7, "values")
                if not 1 <= item <= 255:
                    raise ValueError("item 需为 1..255 的整数")
                key = tuning_catalog.JOINT_VEC_KEY_BY_ITEM.get(item)
                if key is not None:
                    jp = tuning_catalog.JOINT_BY_KEY[key]
                    for j, v in enumerate(values):
                        err = tuning_catalog.check_joint(jp, v, joint_idx=j)
                        if err:
                            self._raise_tuning_validation(err)
                elif any(not math.isfinite(v) for v in values):
                    raise TuningError(
                        "validation", "向量值须为有限数值",
                        message_en="Vector values must be finite")
                arm.set_ff_vec(item, values)
                return None
            if m == "set_ff_scalar":
                item = _int(p, "item")
                sub = _int_value(p.get("sub", 0), "sub")
                value = _num(p, "value")
                if not 1 <= item <= 255:
                    raise ValueError("item 需为 1..255 的整数")
                if not 0 <= sub <= 2:
                    raise ValueError("sub 需为 0..2")
                if not math.isfinite(value):
                    raise TuningError(
                        "validation", "值须为有限数值",
                        message_en="Value must be finite")
                for gp in tuning_catalog.GLOBAL_PARAMS:
                    if gp["item"] != item:
                        continue
                    if sub in gp["subs"]:
                        err = tuning_catalog.check_value(
                            gp["lo"], gp["hi"], value, model=bool(gp["model"]),
                            choices=tuple(gp.get("choices") or ()),
                            label=f"global.{gp['key']}")
                        if err:
                            self._raise_tuning_validation(err)
                    break
                arm.set_ff_scalar(item, sub, value)
                return None
            if m == "ff_preset":
                preset = _int(p, "preset")
                if preset not in (0, 1, 2):
                    raise ValueError("preset 需 0(全关)/1(出厂)/2(全开)")
                arm.ff_preset(preset)
                return None
            if m == "tuning_preset_preview":
                return self._tuning_preset_preview(arm, p)
            if m == "tuning_apply_snapshot":
                return self._tuning_apply_snapshot(arm, p)
            if m == "tuning_export":
                return self._tuning_export(arm)
            if m == "tuning_hyy_preview":
                return self._tuning_hyy_preview(arm, p)
            if m == "tuning_hyy_apply":
                return self._tuning_hyy_apply(arm, p)
            if m == "model_probe":
                return {"supported": bool(tuning_model.probe(arm))}
            if m == "model_get":
                supported = tuning_model.probe(arm)
                if not supported:
                    return {"supported": False, "model": None}
                return {"supported": True, "model": tuning_model.read_model(arm)}
            if m == "model_set_body":
                idx = _int(p, "idx")
                values = _vector(p.get("values"), tuning_catalog.MODEL_BODY_PARAMS, "values")
                if not 0 <= idx < tuning_catalog.MODEL_NBODY:
                    raise ValueError(f"idx 需为 0..{tuning_catalog.MODEL_NBODY - 1}")
                if any(not math.isfinite(v) or abs(v) > tuning_catalog.MODEL_ABS_MAX
                       for v in values):
                    raise TuningError(
                        "validation",
                        f"模型值须有限且 |v| ≤ {tuning_catalog.MODEL_ABS_MAX:g}",
                        message_en=f"Model values must be finite and |v| ≤ "
                                   f"{tuning_catalog.MODEL_ABS_MAX:g}")
                if idx == tuning_catalog.MODEL_NBODY - 1 and values[0] != 0.0:
                    raise TuningError(
                        "validation", "body8 (ee) 质量必须为 0",
                        message_en="body8 (end effector) mass must be 0")
                arm.model.set_body(idx, values)
                return None
            if m == "model_set_jm":
                values = _vector(p.get("values"), tuning_catalog.MODEL_JM_N, "values")
                if any(not math.isfinite(v) or abs(v) > tuning_catalog.MODEL_ABS_MAX
                       for v in values):
                    raise TuningError(
                        "validation",
                        f"模型值须有限且 |v| ≤ {tuning_catalog.MODEL_ABS_MAX:g}",
                        message_en=f"Model values must be finite and |v| ≤ "
                                   f"{tuning_catalog.MODEL_ABS_MAX:g}")
                arm.model.set_jm(values)
                return None
            if m == "model_commit":
                mask = _int_value(p.get("mask", tuning_catalog.MODEL_MASK_WRITTEN), "mask")
                if mask != tuning_catalog.MODEL_MASK_WRITTEN:
                    raise ValueError(
                        f"mask 必须为 0x{tuning_catalog.MODEL_MASK_WRITTEN:X} (body1..7 + jm)")
                self._require_disabled(0x32, "模型提交")
                arm.model.commit(mask)
                return None
            if m == "model_revert":
                self._require_disabled(0x37, "模型回退")
                arm.model.revert()
                return None
            if m == "model_status":
                return tuning_model.status_dict(arm.model.status().value)
            if m == "set_payload":
                arm.set_payload(_num(p, "mass"),
                                _vector(p.get("com") or [0.0, 0.0, 0.0], 3, "com"))
                return None
            if m == "set_gravity_scale":
                arm.set_gravity_scale(_vector(p.get("values"), 7, "values"))
                return None
            if m == "set_inertia_scale":
                arm.set_inertia_scale(_vector(p.get("values"), 7, "values"))
                return None
            if m == "set_gravity_vector":
                arm.set_gravity_vector(_vector(p.get("g"), 3, "g"))
                return None
            if m == "get_ff_vec":
                # ⚠ item 编号**不是猜的**: `arm.set_gravity_scale` 就是 `set_ff_vec(7, …)`,
                # `set_inertia_scale` 就是 `set_ff_vec(8, …)` (见 SDK 的 arm.py)。
                return statemap.jsonable(arm.get_ff_vec(_int(p, "item")).value)
            if m == "get_ff_scalar":
                sub_idx = p.get("sub", 0)
                return statemap.jsonable(
                    arm.get_ff_scalar(_int(p, "item"), _int_value(sub_idx, "sub")).value)
            if m == "get_gravity":
                # ⚠ `q` 可省: 省了就取**最近一帧状态**的关节角。这不是"图省事" ——
                #   工具页的自检要在**同一个姿态**上比前后两次 G(q), 由守护进程给出
                #   这一帧最省事也最不容易错位 (前端手里的 q 可能已经旧了几十毫秒)。
                #   没有状态帧就**拒绝**: 拿 `[0]*n` 冒充姿态会让"写进去了没有"
                #   这个判据悄悄失去意义 —— 那是这条命令唯一的存在理由。
                q_raw = p.get("q")
                if q_raw is None:
                    q_raw = getattr(self._state, "q", None)
                if q_raw is None:
                    raise ValueError("尚未收到状态帧 —— 无法确定 G(q) 的姿态")
                # ⚠ 7 是 **SDK 的 `MODEL_JM_N`**, 不是"这台臂的轴数": 动力学模型恒 9 刚体 /
                #   7 关节, 台架 1J 上也一样 —— 拿轴数当长度会在这条命令上恰好一致、
                #   在别的机型上错得静默。
                q = _vector(q_raw, GRAVITY_JOINT_COUNT, "q")
                return statemap.jsonable(arm.model.get_gravity(q).value)
            if m == "kin_bench":
                return statemap.jsonable(arm.diag.kin_bench().value)
            if m == "license":
                return _license_dict(arm)
            # ⚠ `activate` **不在这里**: 它要拆成"SDK → 网络 → SDK"三段, 由
            #   `Session._activate` 处理 (见那里的说明)。白名单里仍然有它。
            # 白名单与实现**各写一遍**是刻意的: 只在准入处查表的话, 表里加一条而忘了
            # 实现会静默返回 None (前端看到"成功"却什么都没发生)。
            raise UnknownCommandError(m, sorted(COMMANDS))
        except Exception as e:  # noqa: BLE001 - 命令失败是预期结果, 由 server 转成 err
            log.info("命令 %s 失败: %s: %s", m, type(e).__name__, e)
            raise
        finally:
            if m in FLASH_STALL_COMMANDS:
                # ⚠ 返回之后**再**续一段: `0x25`/`0x36` 的 ACK 只表示受理, 真正的擦写
                # 通常发生在这一句之后 (见 `FLASH_STALL_GRACE_S`)。
                self._note_flash_stall()

    def _sdk_call(self, arm: Arm, fn: Callable[[], Any], method: str) -> Any:
        """在命令执行器上跑一段 SDK 访问 —— 与其它 SDK 调用严格串行。

        ⚠ 传输层失败要当场把链路判死: 与 `execute` 的通用分支同一条纪律 (issue #48)。
        """
        try:
            return self._executor.submit(fn).result()
        except litearm.TransportError as e:
            self._note_link_lost(arm, f"命令 {method} 失败: {type(e).__name__}: {e}")
            raise

    def _activate(self, arm: Arm, p: dict) -> dict:
        """在线激活 —— **两段式**: SDK 访问走命令执行器, 网络那一段**不占它**。

        ⚠ 为什么要拆: `_executor` 是单线程的, 而一次激活最坏要等十几秒 (读授权记录在旧
        固件上必等满 1s 超时 + HTTP 超时 10s + 写入 2s + 回读 1s)。占着执行器, 操作员在
        这十几秒里连 `movej` 都发不出去 —— 急停/失能仍然可达 (见 `ENERGY_DOWN_COMMANDS`),
        但"能急停"不等于"能动一下"。

        ⚠ 拆开的代价: 等网络这段时间别的命令可以插进来 (最要紧的是 `enable`), 于是写入
        可能拿到 `ERR{0x3F,0x04}`。那是固件的门禁在说话 —— 如实报给操作员即可, 见
        `docs/ACTIVATION.md` §7。

        返回写入后的**回读记录**: 回读才是"落位"的证据 (ACK 只说明固件答应了)。
        """
        try:
            # ⚠ 唯一出网的设备命令 (见 activation.py 的模块说明)。
            request = activation.build_request(p)
            device_uid = self._sdk_call(arm, lambda: _device_uid(arm), "activate")
            if device_uid is None:
                # ⚠ **不许**退回客户端填的 UID: 那会把注册信息 (个人信息) 发到一个没人
                #   核实过的 UID 上, 而写入注定失败 (docs/ACTIVATION.md §3: UID 必须来自
                #   设备的授权记录)。读不到就在这里停下, 不出一字节。
                raise activation.ActivationError(*_uid_unavailable(arm))
            if device_uid != request["uid"]:
                # ⚠ 消息里**不写两个 UID**: 它是激活服务认的凭据, 而这条消息会进日志文件
                # (issue #79 第 6 点)。前端拿到的是"不一致"这件事, 不是一个可以外传的标识。
                raise activation.ActivationError(
                    "uid_mismatch",
                    "提交的设备 UID 与当前这台机器不一致 —— 请重新读取设备信息后重试")
            # ↓ 这一段在**调用方线程**上跑: 它不碰串口, 不该占着 SDK 那条线程。
            lic = activation.request_license(
                self._activation_url, request, expected_uid=device_uid)
            written = self._sdk_call(arm, lambda: _submit_license(arm, lic), "activate")
            obs.info(obs.ACTIVATE_SUCCEEDED,
                     body=f"在线激活成功 (设备状态 {written.get('stateName', '未知')})",
                     fields={"state": written.get("state"),
                             "state_name": written.get("stateName"),
                             "factory_mode": bool(written.get("factoryMode")),
                             "activation_url": self._activation_url})
            return written
        except Exception as e:  # noqa: BLE001 - 命令失败是预期结果, 由 server 转成 err
            log.info("命令 activate 失败: %s: %s", type(e).__name__, e)
            obs.error(obs.ACTIVATE_FAILED, body=f"在线激活失败: {type(e).__name__}: {e}",
                      fields={"error_kind": type(e).__name__,
                              "reason": getattr(e, "reason", None)},
                      exception=e)
            raise

    def _note_zero_g(self, active: bool, on_event: Optional[Callable[[dict], None]]) -> None:
        """落零重力会话记录, 并让状态立刻反映它 (不必等下一帧状态)。

        `on_event` 是执行器线程 → 事件循环的旁路 (server 层用它把"命令引起的状态变化"
        立刻推给客户端)。
        """
        with self._lock:
            self._zero_g_since = time.monotonic() if active else None
            doc = None if self._state is None else statemap.state_to_dict(
                self._state,
                enabled=bool(getattr(self._state, "enabled", False)),
                zero_g_active=active,
                motion_in_flight=self._motion_in_flight_locked(),
                fault_detail=self._fault_detail)
            if doc is not None:
                self._state_dict = doc
                self._last_arm_enabled = bool(doc.get("enabled"))
                self._last_emit_key = None          # 强制下一拍推一条
        if on_event is not None and doc is not None:
            try:
                on_event({"t": "state", "stamp": round(time.monotonic(), 4),
                          "state": doc})
            except Exception:  # noqa: BLE001
                log.debug("零重力状态事件推送失败", exc_info=True)

    # ------------------------------------------------------------------ 固件升级
    # 这一段的形状与别的命令**刻意不同**, 三条理由:
    #   1. 它跨两个会话 (应用态 CDC → ROM bootloader → 又是应用态), 所以不能用
    #      `_executor` 那条"给还在应用态的臂准备"的单线程域;
    #   2. 它可能跑几十秒 (擦 128KB 扇区 + 写 + 读回), 超过 `COMMAND_TIMEOUT_S`,
    #      所以命令**立即返回**, 进度与结果走广播帧;
    #   3. 它会把设备交出去, 而 `_status` 在那段时间不再是 connected —— 于是
    #      "看进度/取消"必须是不依赖会话的命令 (见 `SESSION_FREE_COMMANDS`)。

    def _run_session_free(self, m: str, p: dict) -> Any:
        """不依赖机械臂会话的几条 —— 在连接判定之前被分派 (见 `execute`)。"""
        if m == "list_ports":
            # 列的是**这台机器**上可能是这台臂的串口, 与当前有没有连上无关。
            return self._port_lister()
        if m == "tuning_catalog":
            return tuning_catalog.catalog_wire()
        if m == "firmware_inspect":
            return self._inspect_image(p)
        if m == "firmware_status":
            return self._upgrade_status()
        if m == "firmware_cancel":
            return self._cancel_upgrade()
        if m == "zero_state":
            return self._zeroing.status()
        raise UnknownCommandError(m, sorted(COMMANDS))

    def _inspect_image(self, p: dict) -> dict:
        """离线校验一份上传的镜像 → 摘要 + token。**不碰设备**。

        分成"先校验、再升级"两步是刻意的: 操作员要在动手之前看见
        "这是哪个版本、多大、会不会碰到许可证扇区", 而校验失败必须发生在
        **任何硬件动作之前**。
        """
        data = p.get("data")
        if not isinstance(data, str) or not data:
            raise dfu.ImageError("image_unreadable", "请求里没有镜像数据 (p.data)")
        if len(data) > MAX_IMAGE_B64:
            raise dfu.ImageError(
                "image_too_large",
                f"上传的镜像太大 ({len(data)} B base64, 上限 {MAX_IMAGE_B64} B) —— "
                f"固件不可能超过 1 MB Flash")
        try:
            raw = base64.b64decode(data, validate=True)
        except (binascii.Error, ValueError) as e:
            raise dfu.ImageError("image_unreadable", f"镜像数据不是合法 base64: {e}")
        name = str(p.get("name") or "firmware").strip() or "firmware"
        blob, summary = dfu.inspect(name, raw)
        token = secrets.token_urlsafe(12)
        with self._lock:
            self._images[token] = (blob, summary)
            self._image_order.append(token)
            while len(self._image_order) > KEEP_INSPECTED_IMAGES:
                self._images.pop(self._image_order.pop(0), None)
        log.info("固件镜像已校验: %s (%d B, 版本 %s)",
                 summary.name, summary.size, summary.version or "未识别")
        obs.info(obs.IMAGE_INSPECTED,
                 body=f"固件镜像已校验: {summary.name} ({summary.size} B, "
                      f"版本 {summary.version or '未识别'})",
                 fields={"name": summary.name, "size": summary.size,
                         "version": summary.version or "",
                         "base": summary.base})
        return {**summary.to_dict(), "token": token}

    def dfu_status(self) -> dict:
        """DFU 侧的事实 —— `/api/health` 与 `firmware_status` 的**唯一**来源。

        三个字段各说一件事, 不要混:

        * `engineReady` / `engine` —— **能不能烧**: pyusb 装没装、libusb 后端在不在
          (`engine.available()`)。与"有没有设备"无关;
        * `present` —— **板子在不在 ROM bootloader 里**: `0483:DF11` 枚举到了。

        为什么要单独一个 `present`: "连不上"有两种完全不同的原因（没插线 / 板子停在
        bootloader），而两者的处置相反 —— 前者去查线, 后者去烧录或断电重上电。只看
        `connected` 分不出来, 界面就只会说"请先连接设备", 而那句话对第二种是错的。

        `location` 是**它插在哪儿**（`1-3.2` 这样的总线-端口链, 见 `dfu.device_location`）:
        这台机器上可能不止一块 STM32, 而"我们找到的是哪一块"光靠 `present` 说不出来 ——
        界面上把它显示出来, 操作员才能自己核对, 免得烧错板子。

        ⚠ `present` 只代表**枚举到**, 不代表打得开: 内核先建设备节点、udev 随后才
        chmod, 这个窗口里 `find_device()` 已经成功而 `open()` 会吃 `EACCES`（真机演练
        抓到过, 见 `_dfu_wait`）。所以它是提示, 不是发令枪 —— 真开烧时 `_dfu_wait`
        仍要自己开一次并处理那个竞态。
        ⚠ 引擎不可用时无从枚举, `present` 一律 `False`: 那属于"能不能烧"的问题
        (`engineReady` 已经在说), 不该在这里冒充成"板子不在"。
        """
        out = {"present": False, "location": "",
               "engine": self._dfu_engine.backend_status(),
               "engineReady": bool(self._dfu_engine.available())}
        if out["engineReady"]:
            try:
                dev = self._dfu_engine.find_device()
            except Exception as e:                             # noqa: BLE001
                # 枚举本身炸了（libusb 半死 / 后端被拔掉）—— 那是"能不能烧"的事, 由
                # `engine` / `engineReady` 说。一次状态查询不该把异常抛给调用方。
                log.warning("DFU 设备枚举失败: %s: %s", type(e).__name__, e)
                dev = None
            if dev is not None:
                out["present"] = True
                out["location"] = dfu.device_location(dev)
        return out

    def _no_session_message(self, present: Optional[bool] = None) -> str:
        """没有应用态会话时对操作员说的那句话 —— **两种情况, 两种处置**。

        `errors.error_to_dict` 会把这句话原样写进 `res` 的 `err.msg` 与 `conn.error`,
        所以它必须能独立读懂, 不能只说"未连接"。

        `present` 已经算好时传进来, 免得在命令热路径上重复枚举 (见 `_execute_command`
        里"不拿着锁枚举"的那条注释)。
        """
        if (self.dfu_status()["present"] if present is None else present):
            return ("未发现应用态设备 —— 检测到一块停在 ROM bootloader (DFU) 的板子: "
                    "它没有串口。请到「设置 → 固件升级」直接烧录, 或断电重新上电")
        return "会话未连接 —— 请先连接设备"

    def _upgrade_status(self) -> dict:
        """当前升级快照 —— 界面重连之后靠它把进度条接回去。

        ⚠ `running` 是**必需的**，不是可有可无的装饰：没有它，界面分不清"这次还在跑"
        与"上一次已经结束" —— 两者都带着最后一条进度的相位（结束那次是 `done`），
        于是刷新页面会看到"升级进行中 · 完成"这种自相矛盾的话。
        """
        # ⚠ 变量名别叫 `dfu`: 那会盖住本模块 import 的 `dfu` 包, 而下面还要用它。
        dfu_facts = self.dfu_status()
        with self._lock:
            job = self._upgrade_job
            progress = dict(self._upgrade_progress or {})
            result = self._upgrade_result
            running = self._upgrading
        if job is None:
            return {"job": None, "engine": dfu_facts["engine"],
                    "engineReady": dfu_facts["engineReady"],
                    "dfuPresent": dfu_facts["present"],
                    "dfuLocation": dfu_facts["location"],
                    "running": False}
        return {"job": job, "engine": dfu_facts["engine"],
                "engineReady": dfu_facts["engineReady"],
                "dfuPresent": dfu_facts["present"],
                "dfuLocation": dfu_facts["location"],
                "running": running,
                "phase": progress.get("phase"),
                "done": progress.get("done", 0),
                "total": progress.get("total", 0),
                "detail": progress.get("detail", ""),
                "result": result}

    def _cancel_upgrade(self) -> dict:
        """请求取消。**只在相位之间与等待类相位生效** —— 见 `job.run_upgrade`。"""
        with self._lock:
            active = self._upgrading
        if not active:
            return {"cancelled": False, "reason": "not_running"}
        self._upgrade_cancel.set()
        return {"cancelled": True}

    def _begin_upgrade(self, arm: Optional[Arm], p: dict) -> dict:
        """校验请求 → 起升级线程 → **立刻返回** (进度走广播帧)。

        `arm is None` 是**正常入口之一**, 不是错误: 板子停在 ROM bootloader 里的时候
        没有应用态会话, 而那时唯一能救它的事就是烧录 (`from_dfu`, 见 `dfu.job`)。
        这条请求能被放进来, 唯一依据是**检测到 `0483:DF11`** (见 `_execute_command`)。
        """
        token = str(p.get("token") or "")
        from_dfu = arm is None
        with self._lock:
            if self._upgrading:
                raise UpgradeBusyError("firmware_upgrade")
            entry = self._images.get(token)
        if entry is None:
            raise FirmwareUpgradeError(
                "image_unreadable",
                "这份镜像不在已校验列表里 (可能已过期) —— 请重新选择文件")
        if p.get("confirm") is not True:
            raise FirmwareUpgradeError(
                "confirm_required",
                # ⚠ 确认那句话要跟着**路径**变: 从应用态升级会先失能(臂会下垂), 而从
                #   DFU 起跑时臂早就没有力矩了 —— 照抄前一句会让操作员以为还要失能一次。
                ("缺少确认标记 (p.confirm) —— 板子在 bootloader 里, 机械臂此刻没有力矩; "
                 "烧录完成后它会复位回应用态" if from_dfu else
                 "缺少确认标记 (p.confirm) —— 升级会先失能, 机械臂失去支撑会下垂"))
        dfu_facts = self.dfu_status()
        if not dfu_facts["engineReady"]:
            # ⚠ 在**任何硬件动作之前**说清缺什么。等跳进 DFU 才发现没引擎, 板子
            #   已经停在 bootloader 里了, 那种失败最难收场。
            raise FirmwareUpgradeError("engine_unavailable", dfu_facts["engine"])
        if from_dfu and not dfu_facts["present"]:
            # 探测到开跑之间板子可能被拔掉/已经复位回应用 —— 在这里说清, 好过等流水线
            # 走到 `wait_dfu` 才发现。
            raise FirmwareUpgradeError(
                "dfu_device_absent",
                "没有检测到处于 DFU (0483:DF11) 的板子 —— 它可能刚被拔掉, "
                "或已经复位回应用态")

        blob, summary = entry
        job = f"fw-{secrets.token_hex(4)}"
        with self._lock:
            # 设备身份在动硬件之前定下来: 升级中途 `_resolved_port` 会被清空,
            # 而交棒与升级结束后的回交都要按同一个身份认设备。
            port = self._resolved_port
            serial = self._arm_serial
            self._upgrade_device = (
                ownership.arm_device(serial or "fake", port or "fake")
                if self._fake else ownership.arm_device(serial, port))
            self._upgrade_lease = None
            self._upgrading = True
            self._upgrade_job = job
            self._upgrade_progress = {"phase": dfu.PHASE_VALIDATE, "done": 0,
                                      "total": summary.size, "detail": ""}
            self._upgrade_result = None
            self._upgrade_cancel = threading.Event()
            self._dfu_session = None
            # 顶栏据此显示"正在升级"; `connected` 也随之转 False —— 那是对的,
            # 设备马上就不在应用态了。
            self._status = "upgrading"
            self._last_error = None
        self._broadcast({"t": "conn", **self.arm_info()})

        th = threading.Thread(target=self._run_upgrade,
                              args=(blob, summary.base, summary, job, from_dfu),
                              name="litearm-dfu", daemon=True)
        with self._lock:
            self._upgrade_thread = th
        th.start()
        log.info("固件升级开始: job=%s 镜像=%s (%d B)",
                 job, summary.name, summary.size)
        obs.info(obs.UPGRADE_STARTED,
                 body=f"固件升级开始: {summary.name} ({summary.size} B)",
                 fields={"job": job, "name": summary.name, "size": summary.size,
                         "version": summary.version or ""})
        return {"job": job, "phase": dfu.PHASE_VALIDATE}

    def _run_upgrade(self, blob: bytes, base: int, summary: Any, job: str,
                     from_dfu: bool = False) -> None:
        """升级线程主体 —— **不许让异常逃出去** (逃出去就只剩一条 WS 断连)。"""
        if from_dfu:
            # 从 bootloader 起跑时没有 `_dfu_enter`, 设备从头到尾归升级所有。
            self._claim_upgrade_lease()

        def emit(progress: "dfu.Progress") -> None:
            doc = progress.to_dict(job)
            with self._lock:
                self._upgrade_progress = doc
            self._broadcast({"t": "firmware_progress", **doc})

        try:
            result = dfu.run_upgrade(blob=blob, base=base, summary=summary,
                                     hooks=_DfuHooks(self), emit=emit,
                                     is_cancelled=self._upgrade_cancel.is_set,
                                     from_dfu=from_dfu)
        except Exception as e:                                 # noqa: BLE001
            # `run_upgrade` 自己已经把一切折成 `Result`; 这一层是"连兜底都炸了"的
            # 最后一道 —— 宁可报一句笼统的失败, 也不能让线程带着栈死掉。
            log.exception("固件升级线程异常结束")
            obs.error(obs.UPGRADE_CRASHED,
                      body=f"固件升级线程异常结束: {type(e).__name__}: {e}",
                      fields={"job": job, "error_kind": type(e).__name__},
                      exception=e)
            result = dfu.Result(False, "flash_failed", f"{type(e).__name__}: {e}")

        doc = result.to_dict(job)
        with self._lock:
            self._upgrading = False
            self._upgrade_result = doc
            self._upgrade_thread = None
            if not result.ok and self._arm is None:
                # 没接回来 ⇒ 会话停在 error 态, 前端顶栏该变红并说明原因。
                self._status = "error"
                self._last_error = f"固件升级失败: {result.message}"
        self._finish_upgrade_lease(result)
        log.info("固件升级结束: job=%s ok=%s reason=%s", job, result.ok, result.reason)
        (obs.info if result.ok else obs.error)(
            obs.UPGRADE_FINISHED,
            body=f"固件升级{'成功' if result.ok else '失败'}: {result.reason}",
            fields={"job": job, "ok": bool(result.ok), "reason": result.reason,
                    "message": result.message,
                    "reconnected": self._arm is not None})
        self._broadcast({"t": "firmware_result", **doc})
        self._broadcast({"t": "conn", **self.arm_info()})

    # ---- `dfu.UpgradeHooks` 的实际动作 (由 `_DfuHooks` 适配) ----
    #
    # ⚠ 这一段抛的是 `dfu.UpgradeError`（**流水线内部**的失败类型），不是本模块的
    #   `FirmwareUpgradeError`（那是"还没开跑就被拒"的类型，走 `err` 应答）。
    #   两者同名不同类，选错的话 `job.run_upgrade` 的 `except UpgradeError` 接不住，
    #   结果会退化成笼统的 `flash_failed` —— 短码丢失，界面说不出是哪一步坏的。

    def _upgrade_arm(self) -> Arm:
        with self._lock:
            arm = self._arm
        if arm is None:
            raise dfu.UpgradeError("not_connected", "会话未连接 —— 请先连接设备")
        return arm

    def _dfu_disarm(self) -> None:
        """失能, 并**等状态帧确认**。见 `UPGRADE_DISARM_TIMEOUT_S`。"""
        arm = self._upgrade_arm()
        self._sdk_call(arm, lambda: arm.disable(), "firmware_upgrade")
        deadline = time.monotonic() + UPGRADE_DISARM_TIMEOUT_S
        while time.monotonic() < deadline:
            st = self._sdk_call(arm, lambda: arm.get_state(refresh=True).value,
                                "firmware_upgrade")
            if st is None or not bool(getattr(st, "enabled", False)):
                # 读不到状态帧就**不拦**: 门禁的权威在固件 (`enabled || enable_pending`
                # 一律回 0x03), 本地预检只为可读性。
                return
            time.sleep(0.05)
        raise dfu.UpgradeError(
            "arm_enabled",
            f"机械臂在 {UPGRADE_DISARM_TIMEOUT_S:.0f}s 内没有失能 —— 不冒险进入 DFU "
            f"(跳转会停 TIM3, 电机 100ms 松开, 有重力负载会下垂)")

    def _dfu_enter(self) -> None:
        """发 `0x15` 并等设备真的离开 CDC, 然后把本会话的 `Arm` 放掉。"""
        arm = self._upgrade_arm()
        # `enter_dfu()` 成功返回时设备**已经**从 CDC 消失, 且该 `Arm` 进终态。
        self._sdk_call(arm, lambda: arm.enter_dfu(), "firmware_upgrade")
        with self._lock:
            self._arm = None
            self._resolved_port = None
            # 最后一帧好数据也要清掉: 设备已经不在应用态了。
            self._state = None
            self._state_dict = None
            self._state_stamp = 0.0
            self._last_emit_key = None
        # 既有交棒路径 (失能 → 进 DFU) 已完成, CDC 会话已关; 现在把租约从
        # 手动控制转给升级持有者。
        self._claim_upgrade_lease()
        log.info("固件升级: 设备已交棒进 ROM bootloader")
        obs.info(obs.ENTERED_BOOTLOADER, body="固件升级: 设备已交棒进 ROM bootloader")

    def _dfu_wait(self, is_cancelled: Callable[[], bool]) -> None:
        """等 `0483:DF11` **可用**（不只是"存在"）, 并把引擎会话**开好**。

        ⚠ **"存在" ≠ "可用"** —— 这是真机演练抓到的。设备一 attach，内核先建出
        `/dev/bus/usb/001/00X`（默认 `root:root 0644`），**udev 随后才**按规则 chmod
        成 0666。而 pyusb 靠 sysfs 枚举，在这个窗口里已经能 `find_device()` 到它 ——
        于是 `open()` 拿到 `[Errno 13] Access denied`，现象是"设备明明在 DFU，却报没权限"。

        所以这里不能只等"枚举出来"，必须**真开一次**；开不了就继续等（udev 只慢几十毫秒）。
        这个竞态与 WSL 无关：任何 Linux 主机上刚热插拔完都可能撞上。
        """
        if not self._dfu_engine.available():
            raise dfu.UpgradeError("engine_unavailable",
                                   self._dfu_engine.backend_status())
        deadline = time.monotonic() + DFU_APPEAR_TIMEOUT_S
        denied = False
        while time.monotonic() < deadline:
            if is_cancelled():
                raise dfu.UpgradeError("cancelled", "已取消")
            dev = self._dfu_engine.find_device()
            if dev is not None:
                session = self._dfu_engine.DfuDevice(dev)
                try:
                    session.open()
                except Exception as e:                             # noqa: BLE001
                    # 权限还没到位 ⇒ 继续等下一轮；别的错直接抛出去（别把真故障说成"没等到设备"）。
                    if not _is_permission_error(e):
                        raise
                    denied = True
                    time.sleep(0.2)
                    continue
                with self._lock:
                    self._dfu_session = session
                return
            time.sleep(0.2)
        if denied:
            raise dfu.UpgradeError(
                dfu.REASON_DFU_PERMISSION,
                "DFU 设备在, 但当前用户打不开它 (打开时报 Access denied)。"
                "Linux 上需要一条 udev 规则："
                'SUBSYSTEM=="usb", ATTR{idVendor}=="0483", '
                'ATTR{idProduct}=="df11", MODE="0666"')
        raise dfu.UpgradeError(
            "dfu_device_absent",
            f"等 {DFU_APPEAR_TIMEOUT_S:.0f}s 没等到 DFU 设备 (0483:DF11) —— "
            f"检查 USB 线; Windows 上还需要 ST 的 WinUSB 驱动")

    def _dfu_flash(self, blob: bytes, base: int,
                   on_progress: Callable[[int, int, str], None]) -> None:
        with self._lock:
            session = self._dfu_session
        if session is None:
            raise dfu.UpgradeError("dfu_device_absent", "没有可用的 DFU 设备")
        # ⚠ 会话在 `_dfu_wait` 里**已经开好**了（见那里的"存在≠可用"）。这里再
        #   `open()` 一次不但多余，还会把那个竞态重新引回来。
        # ⚠ `param_policy="abort"`: `image.inspect` 已经拦过一道, 这里让引擎**自己**
        #   再拦一道。许可证 (扇区 6) 与出厂标定 (扇区 7) 只存在于设备上, 擦掉不可
        #   恢复 —— 两道判据都留着, 因为这一处的代价是不可逆的。
        session.flash(blob, base, progress=on_progress,
                      param_policy="abort", verify=True)

    def _dfu_detach(self) -> None:
        with self._lock:
            session, self._dfu_session = self._dfu_session, None
        if session is not None:
            session.leave(reset=True)
            return
        # ⚠ 没有会话时**也要试一次**。失败可能落在 `enter_dfu` 与 `wait_for_dfu` 之间:
        #   板子已经跳进 bootloader 了, 而我们还没把它打开 (`_dfu_wait` 才开) —— 那正是
        #   "板子留在 bootloader 里像坏了"的那个窗口 (SDK 文档记着它: ACK{0x15} 被丢而设备
        #   照样跳)。此时唯一能救它的就是在设备上发一条 DFU_DETACH, 所以这里现找一个。
        try:
            dev = self._dfu_engine.find_device()
            if dev is None:
                return
            probe = self._dfu_engine.DfuDevice(dev)
            probe.open()
        except Exception:                                          # noqa: BLE001
            # 打不开/找不到都不改变结论: 没有会话可离开, 收尾本来也只是尽力而为。
            return
        try:
            probe.leave(reset=True)
        except Exception:                                          # noqa: BLE001
            pass

    def _dfu_reconnect(self, is_cancelled: Callable[[], bool]) -> Tuple[str, str]:
        """等 CDC 回来并以**新 `Arm`** 重建会话 —— 旧的那个已进终态, 不可复用。"""
        with self._lock:
            gen = self._connect_gen
            hint = self._resolved_port or self._port
        deadline = time.monotonic() + UPGRADE_RECONNECT_WINDOW_S
        attempts = 0
        last = ""
        while time.monotonic() < deadline:
            if is_cancelled():
                raise dfu.UpgradeError("cancelled", "已取消 (镜像已写入)")
            if self._stop.is_set():
                raise dfu.UpgradeError("cancelled", "守护进程正在收尾")
            attempts += 1
            for target in self._recover_candidates(hint):
                try:
                    arm = self._dial_and_claim(target, gen)
                except Exception as e:  # noqa: BLE001 - 设备还没回来是**预期结局**
                    last = f"{target}: {type(e).__name__}: {e}"
                    continue
                if arm is not None:
                    log.info("升级后链路已恢复: port=%s (第 %d 次尝试)", target, attempts)
                    obs.info(obs.FIRMWARE_LINK_RESTORED,
                             body=f"升级后链路已恢复: {target} (第 {attempts} 次尝试)",
                             fields={"port": target, "attempt": attempts,
                                     "firmware": getattr(arm, "firmware", "") or ""})
                    return target, getattr(arm, "firmware", "") or ""
                raise dfu.UpgradeError("reconnect_failed", "重建会话时被断开/收尾")
            self._stop.wait(self._reconnect_period)
        raise dfu.UpgradeError(
            "reconnect_failed",
            f"固件已写入并通过读回校验, 但 {UPGRADE_RECONNECT_WINDOW_S:.0f}s 内没能"
            f"重新连上 ({attempts} 次): {last or '没有发现 STM32 CDC 设备'} —— "
            f"断电重上电即可")


#: 采样记录里保留的状态字段。**刻意不是全部**: `flagNames`/`faultDetail` 这类给人读的
#: 文本每一条都带着, 文件会胖一倍, 而它们在事件 (`conn` 帧与故障记录) 里已经有了。
SAMPLE_FIELDS = ("q", "dq", "tau", "errs", "temps", "fault", "state",
                 "enabled", "faulted", "cartBusy", "seq", "mode", "modeName")


def sample_fields(doc: dict) -> dict:
    """`state` 帧的字典 → 采样记录要落的那几项。

    ⚠ 白名单而不是整份拷贝: 状态帧的字段会随版本增加, 而"日志文件里突然多出一堆
    没人读的字段"是缓慢发生的体积泄漏。要加一项就在这里加。
    """
    return {key: doc[key] for key in SAMPLE_FIELDS if key in doc}


def _is_permission_error(exc: BaseException) -> bool:
    """异常链里有没有 `EACCES` —— 用来把"打不开设备"与"设备没到"分开。

    ⚠ 判据是 `errno`，**不是**消息文本：引擎会把 libusb 的 `USBError` 包成
    `DfuError`（`raise ... from e`），所以顺着 `__cause__`/`__context__` 找 errno 是
    可靠的；去匹配 `"Access denied"` 这种字符串，换一个 libusb 版本/语言就失效。
    """
    seen: set[int] = set()
    e: Optional[BaseException] = exc
    while e is not None and id(e) not in seen:
        seen.add(id(e))
        if getattr(e, "errno", None) == 13:
            return True
        e = e.__cause__ or e.__context__
    return False


class _DfuHooks:
    """把 `Session` 的 `_dfu_*` 动作适配成 `dfu.UpgradeHooks`。

    单独一个适配器而不是让 `Session` 直接实现那几个方法名: `disarm` / `flash` /
    `detach` 这些名字看起来像臂的命令, 挂在 `Session` 的公开面上会让人以为可以
    随手调用 —— 它们只在升级流水线的相位里有意义。
    """

    def __init__(self, session: "Session"):
        self._s = session

    def disarm(self) -> None:
        self._s._dfu_disarm()

    def enter_dfu(self) -> None:
        self._s._dfu_enter()

    def wait_for_dfu(self, is_cancelled: Callable[[], bool]) -> None:
        self._s._dfu_wait(is_cancelled)

    def flash(self, blob: bytes, base: int,
              on_progress: Callable[[int, int, str], None]) -> None:
        self._s._dfu_flash(blob, base, on_progress)

    def detach(self) -> None:
        self._s._dfu_detach()

    def reconnect(self, is_cancelled: Callable[[], bool]) -> Tuple[str, str]:
        return self._s._dfu_reconnect(is_cancelled)


# ---------------------------------------------------------------------- 参数校验
# 三条"立刻拒"的本地预检 (长度/类型/范围) 与 SDK 侧重复 —— 这是**故意的**: SDK 那层
# 的报错要等命令真被执行器取起来才发生 (慢), 而长度不对这类错根本没有下发价值。
# 但值域判据以 SDK 为准 (这里只做 O(1) 能判的), 避免两处漂移出两套语义。


def _tuning_file_source(p: dict) -> Tuple[Optional[str], str, str]:
    """Return ``(content, name, path)`` for a tuning preset / HYY import request.

    The desktop window picks a host path (``path``); a browser without a local
    window sends the chosen file's text instead (``content`` + ``name``).
    """
    content = p.get("content")
    if content is not None:
        if not isinstance(content, str) or not content.strip():
            raise ValueError("content 需为非空字符串")
        if len(content.encode("utf-8")) > MAX_TUNING_SOURCE_BYTES:
            raise TuningError(
                "file_too_large",
                f"文件过大 (上限 {MAX_TUNING_SOURCE_BYTES // 1024} KB)",
                message_en=f"File is too large (limit {MAX_TUNING_SOURCE_BYTES // 1024} KB)",
            )
        name = p.get("name")
        if not isinstance(name, str) or not name.strip():
            raise ValueError("name 需为非空字符串")
        return content, name, ""
    path = p.get("path")
    if not isinstance(path, str) or not path.strip():
        raise ValueError("path 需为非空字符串")
    return None, Path(path).name, path


def _q(p: dict) -> List[float]:
    q = p.get("q")
    if not isinstance(q, (list, tuple)) or not q:
        raise ValueError("movej 需要 q: [关节角…]")
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in q):
        raise ValueError("movej 的 q 必须是数值数组")
    return [float(v) for v in q]


#: float32 可表示的最大有限值 —— SDK 下发位姿用 `struct.pack("<f", …)`，
#: 超过它会在 BEGIN/参数打包时抛 OverflowError（此时命令可能已经发出前半段）。
_FLOAT32_MAX = 3.4028234663852886e38


def _pose_numbers(values: Any, label: str) -> List[float]:
    """校验 6 元位姿里的数值：有限、且在 float32 范围内。"""
    out: List[float] = []
    for v in values:
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError(f"{label} 必须是 6 个数值")
        f = float(v)
        if not math.isfinite(f):
            raise ValueError(f"{label} 不能包含 NaN/Infinity (需有限数值)")
        if abs(f) > _FLOAT32_MAX:
            raise ValueError(f"{label} 数值超出 float32 范围: {f!r}")
        out.append(f)
    return out


def _pose(p: dict) -> List[float]:
    pose = p.get("pose")
    if not isinstance(pose, (list, tuple)) or len(pose) != 6:
        raise ValueError("位姿需 6 元组 [x, y, z, rx, ry, rz]")
    return _pose_numbers(pose, "位姿")


def _poses(p: dict) -> List[List[float]]:
    """多路点参数：1..32 个 6 元组。上限与固件 `CART_MAX_GOAL` 一致。"""
    poses = p.get("poses")
    if not isinstance(poses, (list, tuple)) or not poses:
        raise ValueError("move_path 需要 poses: [[x,y,z,rx,ry,rz], …]")
    if len(poses) > 32:
        raise ValueError("move_path 最多 32 个路点")
    out: List[List[float]] = []
    for i, pose in enumerate(poses):
        if not isinstance(pose, (list, tuple)) or len(pose) != 6:
            raise ValueError(f"poses[{i}] 需 6 元组 [x, y, z, rx, ry, rz]")
        out.append(_pose_numbers(pose, f"poses[{i}]"))
    return out


def _speed(p: dict) -> float:
    """速度 —— 缺省时回 1.0，与 SDK `movej`/`move_l` 的默认值一致。

    ⚠ `move_l` 的 `speed` 是**单条轨迹倍率** 0..1; 全局调速是另一条命令
    (`set_speed`, 整数百分比 0..100 —— `set_speed(1)` 是 1% 速度)。
    ⚠ `speed=0` 按 SDK `_as_speed` 的 0..1 口径仍被接受 (未收紧): 是否该拒绝
    0 倍率需要先确认固件对 0 的处理, 这里保持既有契约。
    """
    if "speed" not in p or p["speed"] is None:
        return 1.0
    v = p["speed"]
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValueError("speed 需数值")
    v = float(v)
    if not 0.0 <= v <= 1.0:
        raise ValueError("speed 需 0..1 (单条轨迹倍率; 全局调速用 set_speed 的 0..100)")
    return v


def _percent(p: dict) -> int:
    v = p.get("percent")
    if isinstance(v, bool) or not isinstance(v, int):
        raise ValueError("percent 需整数百分比 0..100")
    if not 0 <= v <= 100:
        raise ValueError("percent 需 0..100")
    return int(v)


def _idx(p: dict) -> int:
    """0 基关节号 —— 与 SDK 的 `params.*` 口径一致 (UI 显示时才 +1 成 J1..Jn)。"""
    v = p.get("idx")
    if isinstance(v, bool) or not isinstance(v, int):
        raise ValueError("idx 需整数 (0 基关节号)")
    if v < 0:
        raise ValueError("idx 需 >= 0")
    return v


def _num(p: dict, key: str) -> float:
    v = p.get(key)
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValueError(f"{key} 需数值")
    return float(v)


def _int(p: dict, key: str) -> int:
    return _int_value(p.get(key), key)


def _int_value(v: Any, key: str) -> int:
    if isinstance(v, bool) or not isinstance(v, int):
        raise ValueError(f"{key} 需整数")
    return int(v)


def _vector(v: Any, n: int, key: str) -> List[float]:
    """收一个**定长数值向量** —— 长度不对就在这里拒, 不必等固件回 ERR。"""
    if not isinstance(v, (list, tuple)) or len(v) != n:
        raise ValueError(f"{key} 需 {n} 个数值")
    out: List[float] = []
    for x in v:
        if isinstance(x, bool) or not isinstance(x, (int, float)):
            raise ValueError(f"{key} 需 {n} 个数值")
        out.append(float(x))
    return out


#: 授权功能从 1.8.0 起 (见 `docs/ACTIVATION.md` §2)。
_LICENSE_MIN_FW = (1, 8, 0)


def _uid_unavailable(arm: Arm) -> Tuple[str, str]:
    """读不到设备 UID 时的 `(reason, message)`。

    ⚠ 要分两种情况: 固件**本来就没有**授权功能 (1.8.0 之前) 与**这一次没读到**。上游 SDK
    的 `license()` 少传了 `echo_cmd`, 把旧固件回的 `ERR{0x2F,0x00}` 等成了超时 (见
    litearm-python 的 `_wait_keys` 与 `docs/ACTIVATION.md` §4), 于是在当前 SDK 版本里
    两者都表现成"没读到"。这里用固件版本把前者摘出来 —— 否则那台机器的用户拿到的是
    "请检查链路后重试"这句误导话术, 而真正该做的是升级固件。
    """
    ver = getattr(arm, "fw_version", None)
    if ver is not None and tuple(ver) < _LICENSE_MIN_FW:
        return ("firmware_unsupported",
                f"固件 {arm.firmware} 没有授权功能 (需要 "
                f"{_LICENSE_MIN_FW[0]}.{_LICENSE_MIN_FW[1]}.{_LICENSE_MIN_FW[2]} 及以上)")
    return ("device_uid_unavailable",
            "读不到设备授权记录, 无法确认这份凭据属于本机 —— 请检查链路后重试")


def _device_uid(arm: Arm) -> Optional[str]:
    """当前设备的 UID; 读不到 (固件太旧 / 本次无应答) 时 `None`。

    ⚠ 调用方**不许**在 `None` 时退回客户端填的 UID: `activate` 会把注册信息 (个人信息)
    发到那个 UID 上, 而写入注定失败 —— UID 必须来自设备的授权记录
    (`docs/ACTIVATION.md` §3)。正确做法是在出网之前停下, 见 `_uid_unavailable`。
    """
    state = _license_dict(arm)
    return state["uid"] if state.get("supported") is True else None


def _submit_license(arm: Arm, lic: dict) -> dict:
    """把凭据写进设备, 然后**回读确认** —— 成功的 `ACK` 只说明固件答应了。

    回读是这一步唯一的"落位证据" (与 SDK `Arm.activate()` 同一口径)。返回规范化后的
    授权记录, 界面拿到就能直接刷新, 不用再单独查一次。
    """
    arm.activate(cust_id=lic["cust_id"], issued=lic["issued"],
                 flags=lic["flags"], mac=lic["mac"])
    return _license_dict(arm)


def _license_dict(arm: Arm) -> dict:
    """读设备授权记录 → 线上 dict (形状见 `docs/ACTIVATION.md`)。

    `supported` 是**三态**, 不是一个布尔 —— 三者对用户说的话完全不同:

    * `True` —— 读到了记录, 其余字段有效 (未激活时 `cust_id`/`issued`/`flags` 恒 0,
      但 **UID 照回**: 签发凭据用的就是它);
    * `False` —— 固件明确回了 `ERR{0x2F,0x00}`: 这台固件没有授权命令 (太旧);
    * `None` —— 没读到 (本次无应答)。

    ⚠ **今天旧固件走的是 `None` 那条, 不是 `False`**: SDK 的 `license()` 只等
    `RSP_LICENSE(0x4F)` 一条队列, 固件回的那条 `ERR{0x2F,0x00}` 落在它读不到的队列里,
    于是它等满 1s 抛 `MotionTimeoutError` (litearm-python 的 `_wait_keys`; 修法是给那次
    `expect` 补 `echo_cmd`, 属 SDK 仓的另一笔)。这里**必须**把它折成"未确认": 让它冒出去
    的话, 用户看到的是"运动超时", 与"这台固件有没有授权功能"毫不相干。
    """
    try:
        info = arm.license()
    except litearm.UnsupportedByFirmwareError:
        return {"supported": False}
    except litearm.MotionTimeoutError:
        return {"supported": None}
    return {
        "supported": True,
        "state": int(info.state),
        "stateName": info.state_name,
        "activated": bool(info.activated),
        "factoryMode": bool(info.factory_mode),
        "ver": int(info.ver),
        # ⚠ 24 位小写 hex, 与厂商签发器的 `--uid` 参数同一形态 (见 `LicenseInfo.uid_hex`)。
        "uid": info.uid_hex,
        "custId": int(info.cust_id),
        "issued": int(info.issued),
        "flags": int(info.flags),
    }


def _joint_param_dict(jp: Any) -> dict:
    """`JointParam` → 线上 dict。

    ⚠ 键名用 **snake_case** (与 SDK 的 dataclass 字段同名), 不跟状态帧那套 camelCase
    —— 这里的键就是 SDK 的字段名, 改成 camelCase 只会让两边对不上。
    """
    return {
        "idx": int(jp.idx),
        "kp": float(jp.kp),
        "kd": float(jp.kd),
        "tau_max": float(jp.tau_max),
        "q_min": float(jp.q_min),
        "q_max": float(jp.q_max),
    }


def _state_result(state: Any) -> Optional[dict]:
    """把 `movej`/`home` 的 `RobotState` 返回值折成一个小 JSON —— **不是**完整状态帧。

    完整状态帧由 50Hz 轮询那条路推 (`state` 事件), 这里只回"这条命令收尾时臂是什么
    样" (到位判据的收尾帧), 免得每个 `res` 都驮几百字节。
    """
    if state is None:
        return None
    return {
        "q": [statemap._r6(j.q) for j in state.joints],
        "dq": [statemap._r6(j.dq) for j in state.joints],
        "enabled": bool(state.enabled),
        "faulted": bool(state.faulted),
    }
