"""`errors` 的异常 → 线上错误对象转换。"""
from __future__ import annotations

import litearm
from litearm.errors import CommandRejectedError, TransportError

from litearm_studio_daemon.errors import (
    DaemonError,
    GripperEstoppedError,
    MotionBusyError,
    NotConnectedCommandError,
    TrajectoryReplayError,
    UnknownCommandError,
    error_to_dict,
)


def test_basic_shape() -> None:
    assert error_to_dict(TransportError("打不开串口")) == {
        "kind": "TransportError",
        "msg": "打不开串口",
    }


def test_daemon_method_context_uses_its_own_key() -> None:
    """守护进程的命令名走 `method`, 不与固件的 `cmd` 抢同一个键。"""
    out = error_to_dict(ValueError("q 不对"), method="movej")
    assert out["kind"] == "ValueError"
    assert out["method"] == "movej"
    assert "cmd" not in out


def test_command_rejected_keeps_both_method_and_firmware_code() -> None:
    """回归用例 —— 上一版固件码会把 `method` 覆盖掉, 调用方看不到是哪个命令失败。"""
    exc = CommandRejectedError("固件拒绝", cmd=0x01, code=0x03)
    out = error_to_dict(exc, method="movej")
    assert out["kind"] == "CommandRejectedError"
    assert out["method"] == "movej"     # 守护进程视角
    assert out["cmd"] == 0x01           # 固件回显的命令码
    assert out["code"] == 0x03


def test_bool_is_not_treated_as_int() -> None:
    """`True` 也是 `int`, 但它不是命令码 —— 不许填进 `cmd`/`code`。"""

    class Weird(Exception):
        cmd = True
        code = False

    out = error_to_dict(Weird("x"))
    assert "cmd" not in out
    assert "code" not in out


def test_daemon_errors_are_not_sdk_errors() -> None:
    """自造错误刻意不继承 `LiteArmError`: 「命令不在白名单」不是设备故障。"""
    import litearm

    for exc in (UnknownCommandError("nope", ["enable"]),
                MotionBusyError("movej"),
                NotConnectedCommandError("未连接")):
        assert isinstance(exc, DaemonError)
        assert not isinstance(exc, litearm.LiteArmError)
        assert error_to_dict(exc)["kind"] == type(exc).__name__


def test_unknown_command_error_lists_the_whitelist() -> None:
    exc = UnknownCommandError("nope", ["enable", "movej"])
    assert "nope" in str(exc)
    assert "enable" in str(exc) and "movej" in str(exc)


def test_motion_busy_error_says_it_does_not_queue() -> None:
    assert "不排队" in str(MotionBusyError("movej"))


def test_trajectory_replay_error_serializes_progress_and_cause() -> None:
    cause = CommandRejectedError("固件拒绝", cmd=0x08, code=0x03)
    exc = TrajectoryReplayError(
        "回放失败", stage="stream", sample_index=4, sample_total=10,
        elapsed_ms=123, cause=cause)
    out = error_to_dict(exc, method="trajectory_replay")
    assert out == {
        "kind": "TrajectoryReplayError",
        "msg": "回放失败",
        "method": "trajectory_replay",
        "stage": "stream",
        "sampleIndex": 4,
        "sampleTotal": 10,
        "elapsedMs": 123,
        "causeKind": "CommandRejectedError",
        "causeMsg": str(cause),
        "causeCmd": 0x08,
        "causeCode": 0x03,
    }


def test_trajectory_replay_error_serializes_gripper_event_fields() -> None:
    exc = TrajectoryReplayError(
        "夹爪夹取失败", stage="gripper", sample_index=7, sample_total=20,
        elapsed_ms=300, event_index=2, event_total=3,
        event_action="grasp", event_force_n=20.0,
        gripper_stopped=True,
        cause=GripperEstoppedError("夹爪急停已触发"))
    out = error_to_dict(exc, method="trajectory_replay")
    assert out["stage"] == "gripper"
    assert out["eventIndex"] == 2
    assert out["eventTotal"] == 3
    assert out["eventAction"] == "grasp"
    assert out["eventForceN"] == 20.0
    assert out["gripperStopped"] is True
    assert out["sampleIndex"] == 7 and out["sampleTotal"] == 20
    assert out["causeKind"] == "GripperEstoppedError"
    # Zero/absent event metadata and non-finite force are not emitted.
    plain = error_to_dict(TrajectoryReplayError(
        "x", stage="gripper", event_action="release",
        event_force_n=float("nan")))
    assert "eventIndex" not in plain and "eventTotal" not in plain
    assert "eventForceN" not in plain
    assert "gripperStopped" not in plain
    assert plain["eventAction"] == "release"
    assert "eventIndex" not in error_to_dict(TrajectoryReplayError("x"))


def test_trajectory_replay_error_cause_without_cmd_and_bool_metadata() -> None:
    class WeirdCause(Exception):
        cmd = True
        code = False

    exc = TrajectoryReplayError(
        "停止超时", stage="stop", sample_index=2, sample_total=5,
        elapsed_ms=0, cause=WeirdCause("x"))
    out = error_to_dict(exc)
    assert out["kind"] == "TrajectoryReplayError"
    assert out["stage"] == "stop"
    assert out["sampleIndex"] == 2
    assert out["sampleTotal"] == 5
    assert out["elapsedMs"] == 0
    assert out["causeKind"] == "WeirdCause"
    assert out["causeMsg"] == "x"
    assert "causeCmd" not in out and "causeCode" not in out

    plain = TrajectoryReplayError("无原因", stage="precondition")
    out2 = error_to_dict(plain)
    assert "causeKind" not in out2 and "causeMsg" not in out2
    assert out2["stage"] == "precondition"
    assert isinstance(plain, DaemonError)
    assert not isinstance(plain, litearm.LiteArmError)
