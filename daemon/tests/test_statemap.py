"""`statemap` 的纯函数单测 —— 派生状态串与状态帧归一化。"""
from __future__ import annotations

import json

import pytest
from litearm.state import FaultDetail, JointState, RobotState

from litearm_studio_daemon import statemap


def _joint(q: float = 0.0, dq: float = 0.0, tau: float = 0.0,
           t_mos: float = 30.0, t_coil: float = 25.0, err: int = 0) -> JointState:
    return JointState(q=q, dq=dq, tau=tau, t_mos=t_mos, t_coil=t_coil, err=err)


def _state(*, mode: int = 1, mode_name: str = "MOVE_J", flags: int = 0,
           joints=None, joint_fault: int = 0, seq: int = 7) -> RobotState:
    return RobotState(mode=mode, mode_name=mode_name, flags=flags, flag_names=[],
                      seq=seq, joints=joints if joints is not None else [_joint()],
                      joint_fault=joint_fault)


# --------------------------------------------------------------------- 常量对齐

def test_mode_constants_match_sdk() -> None:
    """`MODE_ZERO_G` 必须与 SDK 的 `MODE_NAMES` 同源。

    本模块刻意不 import 私有模块 `litearm._protocol`, 代价就是这个反查:
    固件那侧改了 mode 编号, 这条会红, 而不是静默判错。
    """
    from litearm import _protocol as P

    assert P.MODE_NAMES[statemap.MODE_ZERO_G] == "ZERO_G"


# ----------------------------------------------------------------- 派生状态串

def test_fault_wins_over_everything() -> None:
    assert statemap.state_of(faulted=True, enabled=True, mode=1,
                             zero_g_active=True, motion_in_flight=True,
                             cart_busy=True) == "fault"


@pytest.mark.parametrize("mode", [0, 1])
def test_disabled_when_not_enabled(mode: int) -> None:
    assert statemap.state_of(faulted=False, enabled=False, mode=mode,
                             zero_g_active=False, motion_in_flight=False,
                             cart_busy=False) == "disabled"


def test_ready_when_enabled_and_mode_is_init() -> None:
    """使能且静止的臂在真机上就是 `mode=INIT`(0) —— 必须读成 `ready` (issue 32)。

    `mode` 只在运动命令被接受时才写, 上电后/退出零重力后都停在 `INIT`, 所以它
    **不携带使能信息**; 判 disabled 只能看 `enabled`。
    """
    assert statemap.state_of(faulted=False, enabled=True, mode=0,
                             zero_g_active=False, motion_in_flight=False,
                             cart_busy=False) == "ready"


def test_zero_gravity_from_firmware_mode() -> None:
    assert statemap.state_of(faulted=False, enabled=True, mode=statemap.MODE_ZERO_G,
                             zero_g_active=False, motion_in_flight=False,
                             cart_busy=False) == "zero_gravity"


def test_zero_gravity_from_session_flag() -> None:
    """固件 mode 还没翻转时, 会话自己的记录要兜得住。"""
    assert statemap.state_of(faulted=False, enabled=True, mode=1,
                             zero_g_active=True, motion_in_flight=False,
                             cart_busy=False) == "zero_gravity"


def test_moving_from_local_motion_in_flight() -> None:
    """**不依赖固件 mode 语义** —— 这正是计划里那条「用会话自己的记录判 moving」。"""
    assert statemap.state_of(faulted=False, enabled=True, mode=1,
                             zero_g_active=False, motion_in_flight=True,
                             cart_busy=False) == "moving"


def test_moving_from_cart_busy_bit() -> None:
    assert statemap.state_of(faulted=False, enabled=True, mode=1,
                             zero_g_active=False, motion_in_flight=False,
                             cart_busy=True) == "moving"


def test_ready_when_enabled_and_quiet() -> None:
    assert statemap.state_of(faulted=False, enabled=True, mode=1,
                             zero_g_active=False, motion_in_flight=False,
                             cart_busy=False) == "ready"


def test_priority_order_is_fault_then_disabled_then_zero_g_then_moving() -> None:
    """顺序即优先级: 未使能要压过 zero_g / moving。"""
    assert statemap.state_of(faulted=False, enabled=False, mode=statemap.MODE_ZERO_G,
                             zero_g_active=True, motion_in_flight=True,
                             cart_busy=True) == "disabled"


# ------------------------------------------------------------------- 故障面

def test_fault_list_empty_when_clean() -> None:
    assert statemap.fault_list(_state(joints=[_joint(), _joint()])) == []


def test_fault_list_uses_one_based_joint_numbers() -> None:
    """旧前端字段 `fault[].joint` 是 1 基 (J1..Jn), 与 `fault_axes` 的展示口径一致。"""
    st = _state(joints=[_joint(), _joint(err=0x0B), _joint(err=0x0C)])
    assert statemap.fault_list(st) == [
        {"joint": 2, "errCode": 0x0B},
        {"joint": 3, "errCode": 0x0C},
    ]


def test_fault_list_merges_joint_fault_bitmap_with_zero_code() -> None:
    """断轴位图里的轴即使没有逐轴错码也要出现 (errCode=0)。"""
    st = _state(joints=[_joint(), _joint(), _joint()], joint_fault=0b100)
    assert statemap.fault_list(st) == [{"joint": 3, "errCode": 0}]


def test_fault_list_dedupes_axis_present_in_both_sources() -> None:
    st = _state(joints=[_joint(), _joint(err=0x0E)], joint_fault=0b010)
    assert statemap.fault_list(st) == [{"joint": 2, "errCode": 0x0E}]


# --------------------------------------------------------------- 状态帧归一化

def test_state_to_dict_shape_and_sources() -> None:
    st = _state(
        joints=[_joint(q=0.1, dq=0.2, tau=0.3, t_mos=41.5, t_coil=33.25, err=0),
                _joint(q=-0.4, dq=0.0, tau=0.0, t_mos=42.0, t_coil=34.0, err=0x0B)],
        joint_fault=0b10, seq=99, flags=0x240,
    )
    doc = statemap.state_to_dict(st, enabled=True, zero_g_active=False,
                                 motion_in_flight=False)
    assert doc["q"] == [0.1, -0.4]
    assert doc["dq"] == [0.2, 0.0]
    assert doc["tau"] == [0.3, 0.0]
    assert doc["errs"] == [0, 0x0B]
    assert doc["temps"] == [{"mosTemp": 41.5, "coilTemp": 33.25},
                            {"mosTemp": 42.0, "coilTemp": 34.0}]
    assert doc["fault"] == [{"joint": 2, "errCode": 0x0B}]
    assert doc["mode"] == 1
    assert doc["modeName"] == "MOVE_J"
    assert doc["flags"] == 0x240
    assert doc["jointFault"] == 0b10
    assert doc["faultAxes"] == [1]
    assert doc["enabled"] is True
    assert doc["seq"] == 99
    # `joint_fault` 非 0 ⇒ 有轴被固件断了, 派生状态串必须是 fault (见 `RobotState.faulted`)
    assert doc["faulted"] is True
    assert doc["state"] == "fault"


def test_state_to_dict_reports_fault_state_when_axis_dropped() -> None:
    st = _state(joints=[_joint(), _joint()], joint_fault=0b01)
    doc = statemap.state_to_dict(st, enabled=True)
    assert doc["faulted"] is True
    assert doc["state"] == "fault"


def test_fault_reasons_prefer_051_detail_and_fall_back_to_frame() -> None:
    """0x51 应答优先；没有时回退 1.12.2 状态帧自带的 `fault_reason`，轴号统一 1 基。"""
    st = _state(joints=[_joint() for _ in range(4)], joint_fault=0b1000,
                flags=1 << 11)
    st.fault_reason = [0, 0, 0, 2]
    st.drop_hold_reason = 1
    detail = FaultDetail(fault_tick=42, fault_cause=0x05,
                         fault_reason=[0, 0, 0, 6], drop_hold_reason=2)

    doc = statemap.state_to_dict(st, fault_detail=detail)
    assert doc["faultDetailAvailable"] is True
    assert doc["faultReasons"] == [{
        "joint": 4, "reason": 6,
        "title": "跟随误差超限", "action": "检查负载与堵转 → 复位",
    }]
    english = statemap.state_to_dict(st, fault_detail=detail, locale="en-US")
    assert english["faultReasons"] == [{
        "joint": 4, "reason": 6,
        "title": "following error too large", "action": "check load and jamming → reset",
    }]
    assert doc["dropHoldReason"] == 2
    assert doc["faultTick"] == 42
    assert doc["faultCause"] == 0x05

    # 没有 0x51 应答 -> 状态帧自带的回退
    fallback = statemap.state_to_dict(st)
    assert fallback["faultReasons"] == [{
        "joint": 4, "reason": 2,
        "title": "位置越软限位", "action": "推回限位内 → 复位 → 重新使能",
    }]
    assert fallback["dropHoldReason"] == 1
    assert fallback["faultTick"] == 0
    assert fallback["faultCause"] == 0


def test_state_to_dict_reports_unavailable_fault_detail_for_old_firmware() -> None:
    st = _state(joints=[_joint()], joint_fault=0b1)
    doc = statemap.state_to_dict(st)
    assert doc["faultDetailAvailable"] is False
    assert doc["faultReasons"] == []
    assert doc["dropHoldReason"] == 0


def test_state_to_dict_enabled_argument_overrides_frame_bit() -> None:
    """老固件不上报 flags bit9 ⇒ 会话给的 `enabled` 必须压过帧里那一位。"""
    st = _state(joints=[_joint()])           # flags=0 ⇒ 帧里读出来是"未使能"
    doc = statemap.state_to_dict(st, enabled=True)
    assert doc["enabled"] is True
    assert doc["state"] == "ready"


def test_state_to_dict_enabled_idle_frame_is_ready() -> None:
    """真机 (`Litearm1.8.0-7J`) 使能且静止时的那一帧 —— 见 issue 32。

    `enabled` 走帧里 flags bit9 (512), `WD_TRIPPED` 是 bit1 (2); `mode=0`/`INIT`。
    修好之前这里读出来是 `disabled`, 于是前端 `realEnabled` 永远为假、开关点不动。
    """
    st = _state(mode=0, mode_name="INIT", flags=(1 << 9) | 0b10,
                joints=[_joint(tau=0.4, err=1) for _ in range(7)])
    doc = statemap.state_to_dict(st)
    assert doc["state"] == "ready"
    assert doc["enabled"] is True
    assert doc["mode"] == 0
    assert doc["modeName"] == "INIT"
    assert doc["faulted"] is False


def test_init_mode_does_not_hide_disabled() -> None:
    """反过来也要钉住: `mode` 与使能无关, `enabled=False` 在 INIT 下仍是 `disabled`。"""
    assert statemap.state_of(faulted=False, enabled=False, mode=0,
                             zero_g_active=False, motion_in_flight=False,
                             cart_busy=False) == "disabled"


def test_init_mode_still_falls_through_to_moving() -> None:
    """`mode=INIT` 只是"没在动", 不压制会话侧的在途记录。"""
    assert statemap.state_of(faulted=False, enabled=True, mode=0,
                             zero_g_active=False, motion_in_flight=True,
                             cart_busy=False) == "moving"


# ------------------------------------------------------------------- jsonable

def test_jsonable_unwraps_msg_envelope() -> None:
    from litearm.arm import Msg

    assert statemap.jsonable(Msg(value=(1.0, 2.0), hz=10.0, timestamp=0.0)) == [1.0, 2.0]


def test_jsonable_handles_dataclass_and_nested() -> None:
    st = _state(joints=[_joint(q=0.5)])
    out = statemap.jsonable(st)
    assert out["mode"] == 1
    assert out["joints"][0]["q"] == 0.5


def test_jsonable_falls_back_to_repr_instead_of_raising() -> None:
    class Weird:
        def __repr__(self) -> str:
            return "<weird>"

    assert statemap.jsonable(Weird()) == "<weird>"


def test_non_finite_floats_are_folded_so_a_frame_still_serialises() -> None:
    """NaN/inf 折成 0.0 (issue #134)。

    它们过 `json.dumps(..., allow_nan=False)` 会抛, 而抛的位置是客户端的推送任务或命令
    worker ⇒ 一条坏数值让那个客户端从此收不到任何状态帧 / 做不了任何命令, 而 socket 还
    开着、界面还显示已连接。0.0 与这里"认不出的输入"是同一个口径。
    """
    assert statemap._r6(float("nan")) == 0.0
    assert statemap._r6(float("inf")) == 0.0
    assert statemap._r6(float("-inf")) == 0.0
    assert statemap.jsonable(float("nan")) == 0.0
    assert statemap.jsonable([float("inf"), {"x": float("-inf")}]) == [0.0, {"x": 0.0}]
    # 有限值照旧 (收窄到 6 位仍然生效)。
    assert statemap._r6(1.23456789) == 1.234568
    # 端到端: 拿它拼出来的帧必须真的过得了允许-不合法-NaN 的那个序列化器。
    json.dumps({"q": [statemap._r6(float("nan"))],
                "v": statemap.jsonable({"t": float("inf")})},
               allow_nan=False)
