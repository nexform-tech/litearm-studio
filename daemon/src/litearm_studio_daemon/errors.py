"""`litearm` 异常 → 线上错误对象。

契约见 REFACTOR_PLAN 3.1 节的 `res` 帧:

```jsonc
{"t":"res","id":7,"ok":false,"err":{"kind":"TransportError","msg":"…","cmd":0,"code":0}}
```

即 `{"kind": <类名>, "msg": str(e), "cmd": <可选>, "code": <可选>}`。

⚠ **`kind` 取的是 `type(e).__name__`**, 不是硬编码表 —— 这样 SDK 将来新增异常类时
前端**天然**能拿到新类名 (拿不到的那一类缺陷正是"映射表漏了一条")。
`cmd`/`code` **只在真正带这两个属性的异常上出现** (`CommandRejectedError` 及其子类),
其它异常不填 —— 填 `null` 会比不填更容易被前端误读成"固件回了 0"。
"""
from __future__ import annotations

from typing import Any, Optional

#: 本进程自造的错误类 (`UnknownCommandError` / `MotionBusyError` 等) 也走 `kind`,
#: 它们**不来自** SDK, 前端可以把它们与固件/SDK 异常分开看。这里不维护清单:
#: `kind` 取的就是 `type(e).__name__`, 写一份硬编码的表只会与类名漂移。


def error_to_dict(exc: BaseException, method: Optional[str] = None) -> dict:
    """异常 → 线上错误对象。

    ⚠ **两个"命令"字段不许混用** (这正是上一版的一个真 bug): `method` 是**本守护
    进程**视角的命令名 (`"movej"`), `cmd` 是**固件回显的命令码** (`0x01`)。上一版把
    两者都写进 `cmd`, 于是 `CommandRejectedError` 的固件码会把命令名**覆盖**掉 ——
    调用方再也看不到是哪个命令失败的 (docstring 还写着"各自出现", 与实现相反)。
    现在两者各占一个键。
    """
    out: dict[str, Any] = {
        "kind": type(exc).__name__,
        "msg": str(exc),
    }
    if method is not None:
        out["method"] = method
    # `CommandRejectedError` 的 `.cmd` / `.code` 都是**可编程判定**用的 (见 SDK
    # `errors.py` 的类文档): `.cmd` 是固件回显的命令码, `.code` 是逐命令定义的错误码。
    # ⚠ 用 `hasattr` 而不是 `isinstance` —— 这样 SDK 之外自造的、形状相同的异常
    # (测试桩会用) 也能带出来; 形状不对时不猜, 直接不填。
    for name in ("cmd", "code"):
        val = getattr(exc, name, None)
        if isinstance(val, bool) or not isinstance(val, int):
            continue
        out[name] = int(val)
    # 激活那条路上的错误还带一个**短码** (`reason`): 界面靠它选文案 —— 而文案要分中英文,
    # 所以不能拿 `msg` 当判据 (那是守护进程写的中文)。见 `activation.py`。
    reason = getattr(exc, "reason", None)
    if isinstance(reason, str) and reason:
        out["reason"] = reason
    # 轨迹回放的失败带**进度定位** (阶段/采样点/已走毫秒), 界面据此把"停在哪"说清楚。
    # 与 reason 同一条纪律: 有才填, 不猜; int 字段排除 bool (`True` 不是采样序号)。
    stage = getattr(exc, "stage", None)
    if isinstance(stage, str) and stage:
        out["stage"] = stage
    for attr, key in (("sample_index", "sampleIndex"),
                      ("sample_total", "sampleTotal"),
                      ("elapsed_ms", "elapsedMs")):
        val = getattr(exc, attr, None)
        if isinstance(val, bool) or not isinstance(val, int):
            continue
        out[key] = int(val)
    cause = getattr(exc, "cause", None)
    if cause is not None:
        out["causeKind"] = type(cause).__name__
        out["causeMsg"] = str(cause)
        for attr, key in (("cmd", "causeCmd"), ("code", "causeCode")):
            val = getattr(cause, attr, None)
            if isinstance(val, bool) or not isinstance(val, int):
                continue
            out[key] = int(val)
    # Tuning errors carry a bilingual message and structured detail so the
    # page can explain the refusal in the operator's language.
    msg_en = getattr(exc, "message_en", None)
    if isinstance(msg_en, str) and msg_en:
        out["msgEn"] = msg_en
    detail = getattr(exc, "detail", None)
    if isinstance(detail, dict) and detail:
        out["detail"] = detail
    # 设备所有权冲突 (`OwnershipConflict`): 界面要显示「现在是谁在用」并据此给出
    # 「接管」按钮, 所以设备与当前持有者的结构化信息必须随错误一起上线上。
    for attr in ("device", "holder"):
        val = getattr(exc, attr, None)
        if isinstance(val, dict):
            out[attr] = val
    return out


class DaemonError(Exception):
    """本守护进程自己产生的错误基类 (不来自 SDK, 也不来自固件)。

    ⚠ 刻意**不**继承 `litearm.LiteArmError`: 那个层级表达的是"设备/链路上的事",
    把"前端发来一个不在白名单里的命令"混进去, 会让调用方那句
    `except LiteArmError` 把一个纯协议错误读成设备故障。
    """


class TrajectoryReplayError(DaemonError):
    """示教轨迹回放失败 (`kind` = `TrajectoryReplayError`)。

    除了可读的 `msg`, 还带进度定位:

    * `stage` —— `precondition` | `approach` | `stream` | `hold` | `stop`；
    * `sample_index` / `sample_total` —— 失败时所在的 1 基采样点与总数；
    * `elapsed_ms` —— 失败时的轨迹时间 (毫秒)；
    * `cause` —— 原始 SDK 异常 (若有; `error_to_dict` 会拆成 `causeKind`/`causeMsg`
      以及可能的 `causeCmd`/`causeCode`)。
    """

    def __init__(self, message: str = "", *, stage: str = "",
                 sample_index: int = 1, sample_total: int = 0,
                 elapsed_ms: int = 0,
                 cause: Optional[BaseException] = None):
        super().__init__(message)
        self.stage = str(stage)
        self.sample_index = int(sample_index)
        self.sample_total = int(sample_total)
        self.elapsed_ms = int(elapsed_ms)
        self.cause = cause


class TrajectoryRecordError(DaemonError):
    """示教轨迹录制失败 (`kind` = `TrajectoryRecordError`)。"""


class JointJogError(DaemonError):
    """关节连续点动失败 (`kind` = `JointJogError`)。"""

    def __init__(self, message: str = "",
                 cause: Optional[BaseException] = None):
        super().__init__(message)
        self.cause = cause


class VrBridgeUnreachableError(DaemonError):
    """VR 桥**没有回执**（不可达 / 挂了 / 卡死）—— 与"桥听见了但拒绝"分开。"""

    def __init__(self, endpoint: str, action: str, detail: str = ""):
        message = f"VR 桥 {endpoint} 没有回执（{action}）"
        super().__init__(f"{message}：{detail}" if detail else message)
        self.endpoint = endpoint
        self.action = action


class VrReleaseBlockedError(DaemonError):
    """释放 VR 持有的串口被拦住或失败 (`kind` = `VrReleaseBlockedError`)。"""

    def __init__(self, reason: str, message: str, *,
                 message_en: Optional[str] = None,
                 detail: Optional[dict] = None):
        super().__init__(message)
        self.reason = str(reason)
        self.message_en = message_en or message
        self.detail = dict(detail or {})


class TuningError(DaemonError):
    """Parameter tuning failure (`kind` = `TuningError`).

    ``reason`` is a stable short code (``parse_error``, ``bench_baseline``,
    ``asymmetry_unacknowledged`` …).  ``message`` is Chinese and
    ``message_en`` is the English copy; ``detail`` carries structured fields
    (joint numbers, offending values) for the page.
    """

    def __init__(self, reason: str, message: str, *, message_en: Optional[str] = None,
                 detail: Optional[dict] = None):
        super().__init__(message)
        self.reason = reason
        self.message_en = message_en or message
        self.detail = dict(detail or {})


class ZeroingError(DaemonError):
    """Joint zero-calibration failure (``kind`` = ``ZeroingError``).

    ``reason`` is a stable short code chosen by the page for bilingual copy;
    ``detail`` carries structured fields (axis, current/required firmware,
    per-axis problems).  ``message_en`` mirrors ``TuningError``.
    """

    def __init__(self, reason: str, message: str, *,
                 message_en: Optional[str] = None,
                 detail: Optional[dict] = None,
                 axis: Optional[int] = None):
        super().__init__(message)
        self.reason = str(reason)
        self.message_en = message_en or message
        self.detail = dict(detail or {})
        if axis is not None:
            self.detail.setdefault("axis", int(axis))


class UnknownCommandError(DaemonError):
    """`m` 不在命令白名单里 (`kind` = `UnknownCommandError`)。"""

    def __init__(self, method: str, allowed: list[str]):
        super().__init__(
            f"未知命令 {method!r} —— 只接受白名单: {', '.join(allowed)}")
        self.method = method


class UpdateRequiredError(DaemonError):
    """A release below `minimumVersion` is still installed; motion is refused.

    `kind` = `UpdateRequiredError`.  Only energy-up and motion commands are
    blocked: `estop`, `disable`, `stop_jog`, reads, and firmware operations must
    stay reachable while the operator installs the required update.
    """

    def __init__(self, method: str):
        super().__init__(
            f"当前版本低于最低支持版本, 拒绝 {method} —— 请先在「设置 → 关于与更新」"
            f"安装更新")
        self.method = method


class UpdateInProgressError(DaemonError):
    """An update is being installed; the daemon will restart shortly.

    `kind` = `UpdateInProgressError`.  Motion, energy-up, and writes that the
    restart would cut short are refused after `/api/update/apply` is accepted —
    the `.deb` path can spend minutes in `pkexec`/`apt-get`, and a motion started
    in that window would be interrupted when the window closes.  Emergency
    actions (`estop`, `disable`, `stop_jog`) and reads stay reachable.
    """

    def __init__(self, method: str):
        super().__init__(
            f"更新正在安装, 程序即将重启, 拒绝 {method} —— 请等待新版本启动完成")
        self.method = method


class MotionBusyError(DaemonError):
    """已有运动在飞 —— 新的运动命令**立刻被拒**, 不排队 (`kind` = `MotionBusyError`)。

    计划 2 节原则 3: 「运动互斥 (`motionBusy`) 也在这一层判定」。**不排队**是刻意的:
    排队会把"我以为臂没动、其实马上要动"这个窗口拉长, 而前端此刻显示的是"拒绝"还是
    "稍后执行"完全两回事 —— 拒绝是确定性的, 排队不是。
    """

    def __init__(self, method: str):
        super().__init__(f"已有运动在途, 拒绝 {method} (不排队; 请等它结束或先 estop)")
        self.method = method


class UpgradeBusyError(DaemonError):
    """固件升级在途 —— 除固件命令与降能量动作外, 一切都拒绝
    (`kind` = `UpgradeBusyError`)。

    为什么不排队: 升级会把设备从应用态**交出去**（进 ROM bootloader），这段时间里
    SDK 的 `Arm` 已经进了终态。让别的命令排进来，操作员看到的是"命令卡住了"，
    而不是"现在不能下命令"。
    """

    def __init__(self, method: str):
        super().__init__(
            f"固件升级进行中, 拒绝 {method} —— 设备已交给 ROM bootloader, "
            f"升级期间只有固件操作与降能量动作可用")
        self.method = method


class OwnershipConflict(DaemonError):
    """设备所有权冲突 (`kind` = `OwnershipConflict`)。

    每台设备同一时刻只有一个持有者; 默认**拒绝**并告诉界面现在是谁在用。只有操作员
    显式点「接管」(`takeover: true`) 才会走交棒 (`DeviceRegistry.claim`)。

    `device` / `holder` 是给界面读的结构化字段 (`error_to_dict` 原样带出): `holder`
    里 `owner` 是持有者标识 (`manual` / `vr` / `teleop` / `upgrade`), `label` 是人读
    的名字; 异常释放 (`abnormal`) 时 `owner` 为 `None`, 原因在 `abnormal` 里。
    """

    def __init__(self, reason: str, message: str, *,
                 device: Optional[dict] = None,
                 holder: Optional[dict] = None,
                 message_en: str = ""):
        super().__init__(message)
        self.reason = reason
        self.device = device or {}
        self.holder = holder or {}
        self.message_en = message_en


class FirmwareUpgradeError(DaemonError):
    """升级**开始之前**就被本地拒绝 (`kind` = `FirmwareUpgradeError`)。

    与流水线内部的失败分开：那些走 `firmware_result` 广播帧（升级已经开跑了），
    这一条走普通的 `err` 应答（什么都没发生）。

    `reason` 是面向界面的短码 —— 界面文案只能按它选，不能按 `str(e)` 选（后者是
    中文，英文界面要换一句话）。取值见 `dfu.job` 的 `REASON_*`。
    """

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


class GripperNotConnectedError(DaemonError):
    """A ``gripper.*`` command arrived before a gripper session exists.

    Two causes, and the message must not conflate them: the daemon has no
    gripper session at all (this build or platform has none, or ``--no-gripper``
    was given), or the session exists but is not connected to the bus.  The
    caller cannot act on the first by pressing 连接, so the session answers with
    the one that applies.
    """

    def __init__(self, detail: str = "夹爪会话尚未连接"):
        super().__init__(detail)


class GripperLinkError(DaemonError):
    """The CAN interface is missing, down, or bus-off."""


class GripperFaultActiveError(DaemonError):
    """The drive reports a latched fault (``errorCode`` outside 0 and 1)."""

    def __init__(self, code: int, message: str = ""):
        self.code = int(code)
        super().__init__(message or f"夹爪驱动故障 0x{code:X}")


class GripperCalibrationError(DaemonError):
    """No usable calibration for the requested motion."""


class GripperEstoppedError(DaemonError):
    """Motion refused while the gripper's stop latch is engaged."""


class GripperBusyError(DaemonError):
    """A second long operation (a probe) was requested while one was running."""


#: `NotConnectedCommandError.reason` 的两个取值 —— 界面文案只能按短码选 (与激活、
#: 固件升级同一条纪律)。为什么不合成一句: 这两种"没有会话"的**下一步动作是相反的**
#: —— 一种要人去查线/点「连接」, 另一种叫人别去点「连接」(板子根本没有应用态可连)。
NOT_CONNECTED_NO_SESSION = "no_session"
NOT_CONNECTED_DFU_PRESENT = "dfu_present"


class NotConnectedCommandError(DaemonError):
    """会话未连接时就发命令。

    ⚠ 与 SDK 的 `NotConnectedError` **不同名不同类**: 后者表达"链路/会话没建起来",
    本类表达"守护进程这一侧没有可用的会话对象"。前端只看 `kind`, 两者都是
    `NotConnectedError` / `NotConnectedCommandError`, 可分辨。

    `reason` 说清是**哪一种**"没有会话"（`error_to_dict` 会把它带出去）:

    * `no_session` —— 就是没连上: 下一步是查线、点「连接」;
    * `dfu_present` —— **板子停在 ROM bootloader (DFU) 里**: 它没有应用态可连,
      而把这句话说成"请先连接设备"会把操作员推进一个必然失败的动作里 ——
      他该做的是烧录固件或断电重上电。
    """

    def __init__(self, detail: str = "会话未连接 —— 请先连接设备", *,
                 reason: str = NOT_CONNECTED_NO_SESSION):
        super().__init__(detail)
        self.reason = reason


class PortChangeWhileConnectedError(DaemonError):
    """已经连着时 `connect` 指了**另一个**串口 (`kind` = `PortChangeWhileConnectedError`)。

    ⚠ 这条是"响亮拒绝", 不是"静默忽略": 上一版 `Session.connect(port)` 在已连接时
    直接返回 `True` 并把 `port` 丢掉, 而文档与 PR 都承诺"显式指定的口不做退让" ——
    于是操作员指了 `/dev/ttyACM0`, 界面回"已连接", 链路却仍在 `/dev/ttyACM1` 上。
    那是这个功能最坏的失败形状, 所以契约改成: 换口先 `disconnect()`, 会话**不会**
    自己把活着的链路挪到另一个口上 (挪链路会静默切换正在被驱动的设备)。

    `port` 为空或正是当前链路所在的口 ⇒ 仍是幂等 no-op (`connect` 每次页面加载都会
    自动发一条无参帧, 那条必须保持无声)。
    """

    def __init__(self, connected: str, requested: str):
        super().__init__(
            f"已连接 {connected}；换口请先断开 (本次请求的 {requested} 未生效)")
        self.connected = connected
        self.requested = requested
