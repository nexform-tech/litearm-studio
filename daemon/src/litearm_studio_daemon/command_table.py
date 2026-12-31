"""Arm command whitelist and per-method transport / admission properties.

Single source for method names, descriptions, executor lanes and the command
sets used by the session admission checks and the WebSocket router.

⚠ Safety invariants encoded here:
* `estop`/`disable`/`zero_stop` bypass the ordered queues and the motion mutex.
* `stop_jog` / `trajectory_stop` / `trajectory_record_stop` must stay reachable
  while a motion or stream blocks the normal lane.
* `get_tcp` is the only read that runs in parallel with a motion.
* `movej`/`movej_sync` accept `p.supersede` (latest-wins takeover).
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, FrozenSet, Optional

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

#: 前进/使能类命令 —— 在途时新的运动立刻被拒。
MOTION_GROUP = frozenset({"home", "movej", "movej_sync", "movel", "move_path",
                          "trajectory_replay", "joint_jog_start"})
#: 标零作业进行中只允许标零命令与降能量命令。
ZEROING_GROUP = frozenset({
    "zero_state", "zero_auto", "zero_manual_start", "zero_jog",
    "zero_manual_write", "zero_manual_cancel", "zero_home", "zero_stop",
})
#: 回放后的 follow 保活期间仍可执行 (只读与不切控制模式的参数写入)。
FOLLOW_HOLD_KEEP_GROUP = frozenset({
    "list_ports", "get_tcp", "ik", "get_joint_params", "get_ff_vec",
    "get_ff_scalar", "get_gravity", "kin_bench", "license",
    "set_speed", "set_payload", "set_gravity_vector", "set_gravity_scale",
    "set_inertia_scale", "set_joint_param", "set_joint_limits",
    "trajectory_stop", "trajectory_record_stop",
    "joint_jog_stop",
    "firmware_inspect", "firmware_status",
})
#: 标零保持期间额外允许的命令。
ZEROING_HOLD_KEEP_EXTRA = frozenset({
    "get_joint_motion", "set_joint_motion",
    "tuning_catalog", "tuning_snapshot", "get_ff_mask", "set_ff_mask",
    "set_ff_vec", "set_ff_scalar",
    "ff_preset", "tuning_preset_preview", "tuning_apply_snapshot",
    "tuning_export", "tuning_hyy_preview", "tuning_hyy_apply",
    "model_probe", "model_get", "model_set_body", "model_set_jm",
    "model_status",
})
#: 标零保持期间直接驱动机械臂、触发交棒的命令。
ZEROING_HOLD_HANDOFF_GROUP = frozenset({
    "home", "movej", "movej_sync", "movel", "move_path", "stop_jog",
    "zero_g_start", "trajectory_replay", "joint_jog_start",
})
#: 标零软限位恢复未确认时额外拒绝的命令 (MOTION_GROUP 也在内)。
ZEROING_LIMITS_FAULT_BLOCKED_EXTRA = frozenset({
    "stop_jog", "zero_g_start", "trajectory_record", "save_params",
})
#: 并行只读通道 —— 只允许 get_tcp, 不许顺手扩成配置读取。
READ_GROUP = frozenset({"get_tcp"})
#: 只读参数快照 —— 与 10Hz get_tcp 分通道, 不排在在途运动后面。
READBACK_GROUP = frozenset({"tuning_snapshot"})
#: 读写参数/模型的命令 —— 共用 SDK 应答队列, 经 `_param_gate` 与 `_executor` 互斥。
PARAM_MODEL_GROUP = frozenset({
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
#: 接管命令 —— 必须与在途运动并行, 但不占安全通道。
TAKEOVER_GROUP = frozenset({"stop_jog", "trajectory_stop",
                            "trajectory_record_stop", "joint_jog_stop"})
#: 降能量方向的安全命令 —— 豁免运动互斥, 且不排在普通执行器后面。
ENERGY_DOWN_GROUP = frozenset({"estop", "disable"})
#: 只走安全执行器的命令 (ENERGY_DOWN + zero_stop, 后者会改写会话状态)。
SAFETY_GROUP = ENERGY_DOWN_GROUP | frozenset({"zero_stop"})
#: 录制是长阻塞命令, 不能占住普通执行器。
RECORD_GROUP = frozenset({"trajectory_record"})
#: 接受 `p.supersede` 的最新目标胜出命令。
SUPERSEDE_GROUP = frozenset({"movej", "movej_sync"})
#: 不依赖机械臂会话的命令 (DFU 期间没有会话)。
SESSION_FREE_GROUP = frozenset({
    "firmware_inspect", "firmware_status", "firmware_cancel",
    "zero_state", "list_ports", "tuning_catalog",
})
#: 固件升级相关命令。
FIRMWARE_COMMANDS = frozenset({
    "firmware_inspect", "firmware_upgrade", "firmware_status",
    "firmware_cancel",
})
#: 不在臂白名单里、但同样必须绕过有序队列的命令 (夹爪自己的会话另有旁路)。
EXTRA_PRIORITY_COMMANDS = frozenset({"gripper.stop"})


@dataclass(frozen=True)
class CommandSpec:
    """Transport lane + admission flags for one arm command."""

    lane: str = "normal"       # normal | read | readback | takeover | record | safety
    supersede: bool = False
    motion: bool = False
    param_model: bool = False
    energy_down: bool = False
    zeroing: bool = False
    session_free: bool = False
    follow_hold_keep: bool = False
    zeroing_hold_keep: bool = False
    zeroing_hold_handoff: bool = False
    zeroing_limits_blocked: bool = False


def _lane(name: str) -> str:
    if name in SAFETY_GROUP:
        return "safety"
    if name in READ_GROUP:
        return "read"
    if name in READBACK_GROUP:
        return "readback"
    if name in TAKEOVER_GROUP:
        return "takeover"
    if name in RECORD_GROUP:
        return "record"
    return "normal"


def _spec(name: str) -> CommandSpec:
    return CommandSpec(
        lane=_lane(name),
        supersede=name in SUPERSEDE_GROUP,
        motion=name in MOTION_GROUP,
        param_model=name in PARAM_MODEL_GROUP,
        energy_down=name in ENERGY_DOWN_GROUP,
        zeroing=name in ZEROING_GROUP,
        session_free=name in SESSION_FREE_GROUP,
        follow_hold_keep=name in FOLLOW_HOLD_KEEP_GROUP,
        zeroing_hold_keep=name in (FOLLOW_HOLD_KEEP_GROUP | ZEROING_HOLD_KEEP_EXTRA),
        zeroing_hold_handoff=name in ZEROING_HOLD_HANDOFF_GROUP,
        zeroing_limits_blocked=name in (MOTION_GROUP | ZEROING_LIMITS_FAULT_BLOCKED_EXTRA),
    )


COMMAND_SPECS: Dict[str, CommandSpec] = {name: _spec(name) for name in COMMANDS}

MOTION_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.motion)
ZEROING_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.zeroing)
FOLLOW_HOLD_KEEP_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.follow_hold_keep)
ZEROING_HOLD_KEEP_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.zeroing_hold_keep)
ZEROING_HOLD_HANDOFF_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.zeroing_hold_handoff)
ZEROING_LIMITS_FAULT_BLOCKED_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.zeroing_limits_blocked)
READ_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.lane == "read")
READBACK_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.lane == "readback")
PARAM_MODEL_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.param_model)
TAKEOVER_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.lane == "takeover")
ENERGY_DOWN_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.energy_down)
SESSION_FREE_COMMANDS: FrozenSet[str] = frozenset(
    name for name, spec in COMMAND_SPECS.items() if spec.session_free)


def is_gripper_command(method: str) -> bool:
    """`gripper.` 前缀是夹爪命令的唯一判据 (与 `server` 的分流同一口径)。"""
    return isinstance(method, str) and method.startswith("gripper.")


def command_method(msg: Any) -> Optional[str]:
    """`msg` 是一条 cmd 帧时返回方法名, 否则 `None`。"""
    if not isinstance(msg, dict) or msg.get("t") != "cmd":
        return None
    method = msg.get("m")
    return method if isinstance(method, str) else None


def _supersede_requested(method: str, msg: dict) -> bool:
    spec = COMMAND_SPECS.get(method)
    if spec is None or not spec.supersede:
        return False
    params = msg.get("p")
    return isinstance(params, dict) and params.get("supersede") is True


def frame_lane(msg: Any) -> str:
    """WS transport lane for an upstream frame: bypass | gripper | queue."""
    method = command_method(msg)
    if method is None:
        return "queue"
    spec = COMMAND_SPECS.get(method)
    if spec is not None and spec.lane in ("safety", "read", "readback", "takeover"):
        return "bypass"
    if spec is not None and spec.session_free:
        return "bypass"
    if _supersede_requested(method, msg):
        return "bypass"
    if method in EXTRA_PRIORITY_COMMANDS:
        return "bypass"
    if is_gripper_command(method):
        return "gripper"
    return "queue"


def is_energy_down_msg(msg: Any) -> bool:
    method = command_method(msg)
    if method is None:
        return False
    spec = COMMAND_SPECS.get(method)
    return ((spec is not None and spec.lane == "safety")
            or method in EXTRA_PRIORITY_COMMANDS)


def is_parallel_msg(msg: Any) -> bool:
    method = command_method(msg)
    spec = COMMAND_SPECS.get(method) if method is not None else None
    return spec is not None and (
        spec.lane in ("read", "readback", "takeover") or spec.session_free)


def is_supersede_msg(msg: Any) -> bool:
    method = command_method(msg)
    if method is None:
        return False
    return _supersede_requested(method, msg)


def is_gripper_msg(msg: Any) -> bool:
    method = command_method(msg)
    return method is not None and is_gripper_command(method)
