"""`RobotState` → 线上 JSON 的归一化。

契约见 `litearm-studio/docs/REFACTOR_PLAN.md` 3.3 节「状态字段」: 字段名尽量沿用旧
前端字段名, 让现有面板少改。

本模块只做**纯函数**式的转换 (不持会话、不碰硬件), 因此可以单独跑单测。
"""
from __future__ import annotations

import math
from dataclasses import fields, is_dataclass
from typing import Any, List, Optional

from litearm import errors as litearm_errors

#: 固件 `mode` 里本包要单独认的值 (其余一律走 `mode_name`)。
#: ⚠ 只有零重力一个 —— **`mode` 不携带使能信息**, 不能拿它判 disabled。真机
#: (`Litearm1.8.0-7J`) 的 `mode` 只在运动命令被接受时才写 (`MOVE_J`/`MOVE_JS`/
#: `MOVE_MIT`/`ZERO_G`): 上电后、退出零重力后, 固件都停在 `INIT`(0), 于是「使能且
#: 静止」读出来就是 `mode=0`。早期版本把 `INIT` 当未使能 (无真机证据的假设),
#: 结果是使能成功、守护进程却不认 (issue 32); 现在只认 `enabled` 那一位。
#: ⚠ 这个数与 `MODE_NAMES` 同源, 但**刻意不 import 私有模块** (`litearm._protocol`)
#: —— 那种跨包私有依赖会比一个常量更容易碎。`tests/test_statemap.py` 用 `MODE_NAMES`
#: 反查这个数, 漂了就红。
MODE_ZERO_G = 7


def _r6(x: Any) -> float:
    """浮点收窄到 6 位小数 —— 只为让 50Hz 推送的可读性与帧大小可控, 不改判据。

    ⚠ 非有限值 (NaN / ±inf) 折成 0.0。它们过 `json.dumps(..., allow_nan=False)` 会**抛**,
    而抛的位置在客户端的推送任务里: 一条坏数值就让那个客户端从此收不到任何状态帧, 而
    socket 还开着、界面还显示已连接 (issue #134)。0.0 与"认不出的输入"是同一个口径, 也是
    这个模块对"这一拍不可信"的既有定义值。
    """
    try:
        value = float(x)
    except (TypeError, ValueError):
        return 0.0
    return round(value, 6) if math.isfinite(value) else 0.0


def state_of(*, faulted: bool, enabled: bool, mode: int,
             zero_g_active: bool, motion_in_flight: bool,
             cart_busy: bool) -> str:
    """派生状态串 —— **逐条**照 REFACTOR_PLAN 3.3 的规则, 顺序即优先级。

    ```
    faulted                            -> 'fault'
    未使能                              -> 'disabled'
    mode==ZERO_G(7) 或 zero_g 会话激活  -> 'zero_gravity'
    会话有运动在飞 或 cartBusy          -> 'moving'
    否则                                -> 'ready'
    ```

    ⚠ 「未使能」**只看 `enabled`**, 不看固件 `mode` —— 真机 (`Litearm1.8.0-7J`) 上
    `mode` 只在运动命令被接受时才更新, 使能且静止的臂停在 `INIT`(0)。早先按
    「`mode==INIT` ⇒ 未使能」判会在真机上把已使能的臂报成 `disabled` (issue 32)。

    ⚠ `'moving'` 的判据**故意**取「会话本地有运动在飞 或 `cartBusy`」, 而不是去猜
    固件 `mode` 的语义。
    `cartBusy` 单独 OR 进来有两个用处: ① 侧信道 (别的进程/别的客户端发起的笛卡尔
    规划) 也算; ② **本会话在途**那一段 (前面条件已成立) 不依赖任何固件位。

    ⚠ `zero_g_active` 是**会话自己的**记录 (收到过 `zero_g_start` 且未 `zero_g_stop`),
    mode==7 只是固件侧的证据; 两者取或 —— 固件 mode 未及时翻转、或本地记录还没落章
    时, 另一条路仍然兜得住。
    """
    if faulted:
        return "fault"
    if not enabled:
        return "disabled"
    if mode == MODE_ZERO_G or zero_g_active:
        return "zero_gravity"
    if motion_in_flight or cart_busy:
        return "moving"
    return "ready"


def fault_list(state: Any) -> List[dict]:
    """`{joint, errCode}` 列表 —— 来源 = `joint_fault` 位图 + 逐轴 `err`。

    两条来源的去重规则: 按**关节号**合并, `errCode` 取逐轴 `err` (0 表示该轴被
    `joint_fault` 断了但没报具体错码 —— 断轴本身是固件级故障)。

    ⚠ `joint_fault` 的位序是**0 基** (`state.fault_axes` 就是这个口径), 但旧前端
    字段 `fault[].joint` 用的是**1 基**轴号 (J1..Jn) —— 这里统一输出 1 基, 与
    `fault_axes` 的 "J{a+1}" 展示口径一致。
    """
    axes = set(getattr(state, "fault_axes", []) or [])
    errs = {}
    for i, j in enumerate(getattr(state, "joints", []) or []):
        err = int(getattr(j, "err", 0) or 0)
        if err:
            errs[i] = err
    out = []
    for i in sorted(axes | set(errs)):
        out.append({"joint": i + 1, "errCode": int(errs.get(i, 0))})
    return out


def _fault_pairs(source: Any) -> List[tuple]:
    """`(0 基关节号, 原因码)` —— FaultDetail / RobotState 的 `fault_reasons` 口径。"""
    pairs = getattr(source, "fault_reasons", None)
    if pairs is None:
        raw = getattr(source, "fault_reason", None) or []
        pairs = [(i, r) for i, r in enumerate(raw) if r]
    out = []
    for item in pairs or []:
        try:
            joint, reason = item
        except (TypeError, ValueError):
            continue
        if int(reason or 0) > 0:
            out.append((int(joint), int(reason)))
    return out


def fault_reasons(state: Any, fault_detail: Any = None,
                  locale: Optional[str] = None) -> List[dict]:
    """固件按轴故障原因 `[{joint, reason, title?, action?}]` (joint 1 基)。

    来源优先级与 `litearm-tool-stm32` 一致: 0x51 应答 (`FaultDetail`) 优先, 没有时
    回退到 1.12.2 状态帧自带的 `fault_reason`。1.12.3 起状态帧该字段恒空 —— 此时
    未取到 0x51 就是空列表, 前端据此显示"原因不可知"而不是"无故障"。
    文案由 SDK `FAULT_TEXT` 按 `locale` 给出; 未登记的原因不带 title/action。
    """
    source = None
    if fault_detail is not None and _fault_pairs(fault_detail):
        source = fault_detail
    else:
        source = state
    known = litearm_errors.FAULT_TEXT[litearm_errors.normalize_locale(locale)]
    out = []
    for joint, reason in _fault_pairs(source):
        item = {"joint": joint + 1, "reason": reason}
        hit = known.get(reason)
        if hit is not None:
            item["title"], _cause, item["action"] = hit
        out.append(item)
    return out


def drop_hold_reason(state: Any, fault_detail: Any = None) -> int:
    """整臂掉线刚性持位原因 `DROP_R_*` —— 0x51 应答优先, 其次状态帧自带。"""
    value = 0
    if fault_detail is not None:
        value = int(getattr(fault_detail, "drop_hold_reason", 0) or 0)
    if not value:
        value = int(getattr(state, "drop_hold_reason", 0) or 0)
    return value


def state_to_dict(state: Any, *, enabled: Optional[bool] = None,
                  zero_g_active: bool = False,
                  motion_in_flight: bool = False,
                  fault_detail: Any = None,
                  locale: Optional[str] = None) -> dict:
    """`RobotState` → 3.3 节那张表的 JSON 对象 (纯转换, 不做任何判断以外的加工)。

    三个参数各有各的来源, 别把它们当成同一个口径:

    * `enabled` —— 传进来就用它; 传 `None` 才回落到状态帧的 flags bit9。**帧外没有更
      权威的记录**: 会话只是把同一个 bit 原样传进来 (`_poll_once` / `_note_zero_g`),
      这个参数在那边只当测试缝用。bit9 只从 1.5.0 起上报, 而 `MIN_FW` 就是 (1, 5, 0),
      所以本守护进程接受的固件都会报它。
    * `zero_g_active` / `motion_in_flight` —— 这两个状态帧里没有对应的位, 只能由会话
      按自己记的账传进来 (与 `state_of` 的口径一致)。
    * `fault_detail` —— 会话按需查询到的 0x51 应答 (`FaultDetail`); 没有就回退状态帧。
    """
    joints = list(getattr(state, "joints", []) or [])
    cart_busy = bool(getattr(state, "cart_busy", False))
    faulted = bool(getattr(state, "faulted", False))
    en = bool(getattr(state, "enabled", False)) if enabled is None else bool(enabled)
    mode = int(getattr(state, "mode", 0) or 0)
    return {
        # 逐轴向量
        "q": [_r6(j.q) for j in joints],
        "dq": [_r6(j.dq) for j in joints],
        "tau": [_r6(j.tau) for j in joints],
        "errs": [int(j.err) for j in joints],
        "temps": [{"mosTemp": _r6(j.t_mos), "coilTemp": _r6(j.t_coil)} for j in joints],
        # 故障面
        "fault": fault_list(state),
        # 固件原生诊断量
        "mode": mode,
        "modeName": str(getattr(state, "mode_name", "")),
        "flags": int(getattr(state, "flags", 0) or 0),
        "flagNames": list(getattr(state, "flag_names", []) or []),
        "jointFault": int(getattr(state, "joint_fault", 0) or 0),
        "faultAxes": list(getattr(state, "fault_axes", []) or []),
        # SDK 已算好的派生量
        "enabled": en,
        "cartBusy": cart_busy,
        "faulted": faulted,
        "faultDetail": str(getattr(state, "fault_detail", "")),
        # [1.12.3] 按轴故障原因 (0x51) —— 前端按原因码本地化; 旧固件 bit11=0。
        "faultDetailAvailable": bool(
            getattr(state, "fault_detail_available", False)),
        "faultReasons": fault_reasons(state, fault_detail, locale),
        "dropHoldReason": drop_hold_reason(state, fault_detail),
        "faultTick": int(getattr(fault_detail, "fault_tick", 0) or 0)
        if fault_detail is not None else 0,
        "faultCause": int(getattr(fault_detail, "fault_cause", 0) or 0)
        if fault_detail is not None else 0,
        # 帧序号: 前端可用它判"这一帧是不是新的" (计划 3.3 没点名, 但它零成本且
        # 是 `seq` 唯一的上行通道 —— 见 README「对计划文档的偏离/补充」)。
        "seq": int(getattr(state, "seq", 0) or 0),
        # 派生状态串
        "state": state_of(faulted=faulted, enabled=en, mode=mode,
                          zero_g_active=zero_g_active,
                          motion_in_flight=motion_in_flight, cart_busy=cart_busy),
    }


def jsonable(value: Any) -> Any:
    """把 SDK 返回值压成**可 JSON 序列化**的形状 (命令应答 `v` 字段用)。

    覆盖 SDK 实际会返回的几类: `None` / 基本类型 / `list` / `tuple` /
    `Msg` 信封 (取 `.value`) / dataclass (如 `CartPlan`) / `RobotState`。认不出的
    类型退回 `repr` —— **不抛**, 因为"应答里有个怪值"不该把整条命令判成失败。
    """
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        # 非有限值同 `_r6`: 序列化器会抛, 而它在应答路径上抛会带走那条命令 worker
        # (issue #134)。命令层收到的读数不该是 NaN, 真收到了也得先能发出去。
        return value if math.isfinite(value) else 0.0
    if isinstance(value, (list, tuple)):
        return [jsonable(v) for v in value]
    if isinstance(value, dict):
        return {str(k): jsonable(v) for k, v in value.items()}
    # `Msg` 信封 (`get_tcp` 等 11 个读口): 命令层已经取过 `.value`, 这里再兜一层。
    # ⚠ `Msg` **本身就是 dataclass**, 所以判据**不能**写成 `not is_dataclass(value)` ——
    # 那样这条分支永远走不到 (上一版的真 bug, 由 `test_jsonable_unwraps_msg_envelope`
    # 钉住)。改用形状判据 (`value`/`hz`/`timestamp` 三件套), 顺带避免为这一处 import SDK。
    if (hasattr(value, "value") and hasattr(value, "hz")
            and hasattr(value, "timestamp")):
        return jsonable(value.value)
    if is_dataclass(value) and not isinstance(value, type):
        return {f.name: jsonable(getattr(value, f.name)) for f in fields(value)}
    return repr(value)
