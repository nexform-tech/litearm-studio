"""示教轨迹流式回放 (`trajectory_replay` / `trajectory_stop`) 的单测。

纯流式逻辑用注入的假时钟/假 sleep 驱动, 不睡真实时间; Session 集成用例在
`--fake` 会话上跑, 用假 arm 方法记录调用。
"""
from __future__ import annotations

import threading
import time
from types import SimpleNamespace

import litearm
import pytest

from litearm_studio_daemon import trajectory_replay as tr
from litearm_studio_daemon.errors import (
    GripperEstoppedError,
    GripperFaultActiveError,
    GripperNotConnectedError,
    MotionBusyError,
    TrajectoryReplayError,
    error_to_dict,
)
from litearm_studio_daemon.session import (
    COMMANDS,
    MOTION_COMMANDS,
    TAKEOVER_COMMANDS,
    Session,
)


def _wait(pred, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(0.01)
    return False


class FakeClock:
    def __init__(self, start: float = 0.0):
        self.now = float(start)

    def __call__(self) -> float:
        return self.now

    def sleep(self, dt: float) -> None:
        self.now += max(0.0, float(dt))


class FakeArm:
    def __init__(self, n: int = 2):
        self.n = n
        self._motion_serial = threading.RLock()
        self.move_timeout = 15.0
        self.sync_calls: list = []
        self.follow_calls: list = []
        self.hold_calls: list = []
        self.sync_timeout_seen: list = []
        self.hold_timeout_seen: list = []
        self.sync_hook = None
        self.follow_hook = None
        self.hold_hook = None

    def movej_sync(self, q, speed=1.0):
        self.sync_calls.append((list(q), speed))
        self.sync_timeout_seen.append(self.move_timeout)
        if self.sync_hook is not None:
            return self.sync_hook(self, q, speed)
        return None

    def movej(self, q, speed=1.0):
        self.hold_calls.append((list(q), speed))
        self.hold_timeout_seen.append(self.move_timeout)
        if self.hold_hook is not None:
            return self.hold_hook(self, q, speed)
        return None

    def joint_follow(self, q, dq, kp, kd):
        self.follow_calls.append(
            (list(q), list(dq), list(kp), list(kd)))
        if self.follow_hook is not None:
            return self.follow_hook(self, len(self.follow_calls), q, dq)
        return None


def _samples_basic(n: int = 2):
    return [
        {"t": 0.0, "q": [0.0] * n, "dq": [0.0] * n},
        {"t": 0.1, "q": [1.0] * n, "dq": [2.0] * n},
    ]


def _plan(samples, speed: float = 1.0, n_joints: int = 0) -> tr.TrajectoryPlan:
    return tr.validate_trajectory_params(
        {"samples": samples, "speed": speed}, n_joints=n_joints)


def _stream(arm, plan, clock=None, sleep=None, **kwargs):
    if clock is None:
        clock = FakeClock()
    if sleep is None:
        sleep = clock.sleep
    kwargs.setdefault("get_state", lambda: None)
    return tr.stream_trajectory(
        arm, plan, clock=clock, sleep=sleep, **kwargs)


# ------------------------------------------------------------------ 参数校验

@pytest.mark.parametrize("params", [
    {},
    {"samples": "nope"},
    {"samples": []},
    {"samples": [{"t": 0.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [None] * (tr.TRAJECTORY_MAX_SAMPLES + 1)},
    {"samples": [1, {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"q": [0.0], "dq": [0.0]}, {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": True, "q": [0.0], "dq": [0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": "0", "q": [0.0], "dq": [0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": float("nan"), "q": [0.0], "dq": [0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": float("inf"), "q": [0.0], "dq": [0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": -0.1, "q": [0.0], "dq": [0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": [0.0], "dq": [0.0]},
                 {"t": 0.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": [0.0], "dq": [0.0]},
                 {"t": -1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": [], "dq": []},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": "x", "dq": [0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": [0.0], "dq": []},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": [0.0, 0.0], "dq": [0.0]},
                 {"t": 1.0, "q": [0.0, 0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": [True], "dq": [0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": ["x"], "dq": [0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": [float("nan")], "dq": [0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": [0.0], "dq": [float("inf")]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": [{"t": 0.0, "q": [0.0, 0.0], "dq": [0.0, 0.0]},
                 {"t": 1.0, "q": [0.0], "dq": [0.0]}]},
    {"samples": _samples_basic(), "speed": True},
    {"samples": _samples_basic(), "speed": "fast"},
    {"samples": _samples_basic(), "speed": float("nan")},
    {"samples": _samples_basic(), "speed": float("inf")},
    {"samples": _samples_basic(), "speed": 0.09},
    {"samples": _samples_basic(), "speed": 1.01},
    {"samples": _samples_basic(), "speed": 1.5},
    {"samples": _samples_basic(), "speed": 2.0},
])
def test_validation_rejects_bad_params(params) -> None:
    with pytest.raises(ValueError) as exc:
        tr.validate_trajectory_params(params)
    assert str(exc.value)


def test_validation_speed_defaults_and_boundaries() -> None:
    assert tr.validate_trajectory_params(
        {"samples": _samples_basic()}).speed == 1.0
    assert tr.validate_trajectory_params(
        {"samples": _samples_basic(), "speed": None}).speed == 1.0
    assert tr.validate_trajectory_params(
        {"samples": _samples_basic(), "speed": 0.1}).speed == 0.1
    assert tr.validate_trajectory_params(
        {"samples": _samples_basic(), "speed": 0.25}).speed == 0.25
    # 只允许放慢 (≤1×)：加速会让轨迹变形。
    assert tr.TRAJECTORY_MAX_SPEED == 1.0
    assert tr.validate_trajectory_params(
        {"samples": _samples_basic(), "speed": 1.0}).speed == 1.0


def test_validation_checks_arm_joint_count() -> None:
    with pytest.raises(ValueError) as exc:
        tr.validate_trajectory_params(
            {"samples": _samples_basic(2)}, n_joints=7)
    assert "关节数" in str(exc.value)
    plan = tr.validate_trajectory_params(
        {"samples": _samples_basic(2)}, n_joints=2)
    assert plan.joint_count == 2 and plan.total == 2
    # 非严格递增时间与负数首点都拒绝
    with pytest.raises(ValueError):
        tr.validate_trajectory_params({"samples": [
            {"t": 0.0, "q": [0.0], "dq": [0.0]},
            {"t": 0.0, "q": [1.0], "dq": [0.0]},
        ]})


# ------------------------------------------------------------------ 插值/节拍

def test_interpolation_is_linear_and_clamps_at_ends() -> None:
    plan = tr.validate_trajectory_params({"samples": [
        {"t": 0.0, "q": [0.0, 1.0], "dq": [0.0, -1.0]},
        {"t": 1.0, "q": [2.0, 3.0], "dq": [4.0, 5.0]},
        {"t": 3.0, "q": [6.0, 7.0], "dq": [8.0, 9.0]},
    ]})
    s = plan.trajectory.sample_at(-1.0)
    assert list(s.q) == [0.0, 1.0] and list(s.dq) == [0.0, -1.0]
    s = plan.trajectory.sample_at(0.5)
    assert s.q == pytest.approx([1.0, 2.0])
    assert s.dq == pytest.approx([2.0, 2.0])
    s = plan.trajectory.sample_at(1.0)
    assert s.q == pytest.approx([2.0, 3.0])
    assert s.dq == pytest.approx([4.0, 5.0])
    s = plan.trajectory.sample_at(2.0)
    assert s.q == pytest.approx([4.0, 5.0])
    assert s.dq == pytest.approx([6.0, 7.0])
    s = plan.trajectory.sample_at(4.0)
    assert list(s.q) == [6.0, 7.0] and list(s.dq) == [8.0, 9.0]


def test_sample_index_and_tick_count() -> None:
    times = (0.0, 0.05, 0.1, 0.15, 0.2, 0.24)
    assert tr.sample_index_at(times, 0.0, 6) == 1
    assert tr.sample_index_at(times, 0.09, 6) == 2
    assert tr.sample_index_at(times, 0.1, 6) == 3
    assert tr.sample_index_at(times, 0.24, 6) == 6
    assert tr.sample_index_at(times, 99.0, 6) == 6
    assert tr.tick_count(0.1, 1.0) == 11
    assert tr.tick_count(0.1, 2.0) == 6
    assert tr.tick_count(0.1, 0.5) == 21
    assert tr.tick_count(1.0, 2.0) == 51
    assert tr.tick_count(1.0, 0.5) == 201


def test_streaming_scales_dq_and_tick_count_for_speed() -> None:
    for speed, expected_frames in ((1.0, 11), (0.5, 21)):
        arm = FakeArm(n=2)
        plan = _plan(_samples_basic(2), speed=speed)
        result = _stream(arm, plan)
        assert len(arm.follow_calls) == expected_frames
        assert result["frames"] == expected_frames
        assert result["total"] == 2
        assert result["interrupted"] is False
        assert result["lateTicks"] == 0
        first_q, first_dq, kp, kd = arm.follow_calls[0]
        assert first_q == pytest.approx([0.0, 0.0])
        assert first_dq == pytest.approx([0.0, 0.0])
        assert kp == [tr.TRAJECTORY_KP] * 2
        assert kd == [tr.TRAJECTORY_KD] * 2
        last_q, last_dq, _, _ = arm.follow_calls[-1]
        assert last_q == pytest.approx([1.0, 1.0])
        assert last_dq == pytest.approx([2.0 * speed, 2.0 * speed])
        # 逐拍核对插值: traj_t = min(k * 0.01 * speed, 0.1), q = traj_t / 0.1
        for k, (q, dq, _kp, _kd) in enumerate(arm.follow_calls):
            traj_t = min(k * 0.01 * speed, 0.1)
            frac = traj_t / 0.1
            assert q == pytest.approx([frac] * 2)
            assert dq == pytest.approx([2.0 * frac * speed] * 2)
        assert arm.move_timeout == 15.0


def test_progress_frames_cover_approach_stream_and_hold() -> None:
    arm = FakeArm(n=2)
    samples = [
        {"t": 0.0, "q": [0.0, 0.0], "dq": [0.0, 0.0]},
        {"t": 0.05, "q": [0.1, 0.0], "dq": [0.0, 0.0]},
        {"t": 0.10, "q": [0.2, 0.0], "dq": [0.0, 0.0]},
        {"t": 0.15, "q": [0.3, 0.0], "dq": [0.0, 0.0]},
        {"t": 0.20, "q": [0.4, 0.0], "dq": [0.0, 0.0]},
        {"t": 0.24, "q": [0.48, 0.0], "dq": [0.0, 0.0]},
    ]
    plan = _plan(samples)
    progress: list[dict] = []
    events: list[str] = []

    def on_progress(frame):
        progress.append(frame)
        events.append(frame["phase"])

    arm.sync_hook = lambda a, q, speed: events.append("sync") or None
    result = _stream(arm, plan, on_progress=on_progress)
    assert result["frames"] == 25
    assert events[0] == "approach" and events[1] == "sync"
    phases = [p["phase"] for p in progress]
    assert phases[0] == "approach"
    assert phases[-1] == "hold"
    stream = [p for p in progress if p["phase"] == "stream"]
    # 首拍 + 每 10 拍 + 末拍 (25 拍) ⇒ 4 帧
    assert len(stream) == 4
    assert [p["elapsedMs"] for p in stream] == [0, 90, 190, 240]
    assert [p["current"] for p in stream] == [1, 2, 4, 6]
    for p in progress:
        assert set(p) == {"t", "phase", "current", "total", "elapsedMs",
                          "durationMs"}
        assert p["t"] == "trajectory_progress"
        assert p["total"] == 6
        assert p["durationMs"] == 240
        assert 1 <= p["current"] <= 6
        assert 0 <= p["elapsedMs"] <= 240
    assert progress[0]["current"] == 1 and progress[0]["elapsedMs"] == 0
    assert progress[-1]["current"] == 6
    assert progress[-1]["elapsedMs"] == 240


def test_late_ticks_are_counted_when_clock_overruns() -> None:
    arm = FakeArm(n=1)
    plan = _plan([
        {"t": 0.0, "q": [0.0], "dq": [0.0]},
        {"t": 0.05, "q": [1.0], "dq": [0.0]},
    ])
    clock = FakeClock()

    def follow(_, idx, q, dq):
        clock.now += 0.03          # 每拍耗时 30ms ≫ 10ms 周期

    arm.follow_hook = follow
    result = _stream(arm, plan, clock=clock, sleep=lambda _dt: None)
    assert result["frames"] == 6
    assert result["lateTicks"] == 6


# ------------------------------------------------------------------ 接近/保持/错误

def test_approach_timeout_tolerates_small_steady_residual() -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.4, -0.2], enabled=True, faulted=False)
    first_q = [0.5, -0.2]
    plan = _plan([
        {"t": 0.0, "q": first_q, "dq": [0.0, 0.0]},
        {"t": 0.02, "q": [0.5, -0.2], "dq": [0.0, 0.0]},
    ])

    def sync(_arm, q, speed):
        state.q = [0.55, -0.2]     # 残差 0.05 rad <= 0.10
        raise litearm.MotionTimeoutError("未到位, 超时 1.5s")

    arm.sync_hook = sync
    result = _stream(arm, plan, get_state=lambda: state)
    assert result["frames"] == 3
    assert result["interrupted"] is False
    expected_budget = max(
        1.5, 0.1 / (tr.TRAJECTORY_APPROACH_SPEED * 1.75) + 1.5)
    assert arm.sync_timeout_seen == [pytest.approx(expected_budget)]
    assert arm.move_timeout == 15.0
    assert arm.follow_calls, "接近容忍后应继续流式回放"
    assert arm.hold_calls, "正常结束必须发保持 movej"


def test_approach_timeout_far_from_start_aborts_without_hold() -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.0, 0.0], enabled=True, faulted=False)
    plan = _plan(_samples_basic(2))
    first_q = [0.0, 0.0]

    def sync(_arm, q, speed):
        state.q = [0.11, 0.0]      # 残差 0.11 > 0.10
        raise litearm.MotionTimeoutError("未到位")

    arm.sync_hook = sync
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, get_state=lambda: state)
    err = exc.value
    assert err.stage == "approach"
    assert err.sample_index == 1
    assert err.sample_total == 2
    assert err.elapsed_ms == 0
    assert isinstance(err.cause, litearm.MotionTimeoutError)
    assert err.cause is not None
    assert arm.follow_calls == []
    assert arm.hold_calls == []
    assert arm.move_timeout == 15.0
    assert tuple(first_q) == plan.samples[0].q


def test_approach_without_state_uses_conservative_budget() -> None:
    """没有状态帧时不能只等 1.5s 下限 —— 从远处接近会被误报超时。"""
    arm = FakeArm(n=2)
    plan = _plan([
        {"t": 0.0, "q": [0.5, 0.0], "dq": [0.0, 0.0]},
        {"t": 0.02, "q": [0.5, 0.0], "dq": [0.0, 0.0]},
    ])
    _stream(arm, plan, get_state=lambda: None)
    expected = max(
        1.5,
        (0.5 + 3.141592653589793)
        / (tr.TRAJECTORY_APPROACH_SPEED * 1.75) + 1.5)
    assert arm.sync_timeout_seen == [pytest.approx(expected)]
    assert arm.move_timeout == 15.0


def test_approach_timeout_rejected_when_state_disabled_or_faulted() -> None:
    # 未使能: 接近超时后不能容忍残差, 仍归到 approach 阶段。
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.0, 0.0], fault_detail="",
                            enabled=False, faulted=False)

    def sync(_arm, q, speed):
        raise litearm.MotionTimeoutError("未到位")

    arm.sync_hook = sync
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, _plan(_samples_basic(2)), get_state=lambda: state)
    assert exc.value.stage == "approach"
    assert arm.hold_calls == []

    # 故障态由工具在开始前拒绝 (precondition), 同样不发任何运动。
    arm2 = FakeArm(n=2)
    faulted = SimpleNamespace(q=[0.0, 0.0], fault_detail="FAULT",
                              enabled=True, faulted=True)
    with pytest.raises(TrajectoryReplayError) as exc2:
        _stream(arm2, _plan(_samples_basic(2)), get_state=lambda: faulted)
    assert exc2.value.stage == "precondition"
    assert arm2.sync_calls == [] and arm2.hold_calls == []


def test_approach_transport_error_propagates_and_other_errors_wrap() -> None:
    arm = FakeArm(n=2)
    plan = _plan(_samples_basic(2))

    def lost(_arm, q, speed):
        raise litearm.TransportError("链路断了")

    arm.sync_hook = lost
    with pytest.raises(litearm.TransportError):
        _stream(arm, plan)
    assert arm.move_timeout == 15.0
    assert arm.hold_calls == []

    arm2 = FakeArm(n=2)

    def rejected(_arm, q, speed):
        raise litearm.CommandRejectedError("拒绝", cmd=1, code=6)

    arm2.sync_hook = rejected
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm2, plan)
    err = exc.value
    assert err.stage == "approach"
    assert isinstance(err.cause, litearm.CommandRejectedError)
    assert err.sample_index == 1 and err.sample_total == 2
    assert arm2.hold_calls == []


def test_stop_before_approach_makes_no_motion_at_all() -> None:
    arm = FakeArm(n=2)
    stop = threading.Event()
    stop.set()
    progress: list[dict] = []
    result = _stream(arm, _plan(_samples_basic(2)), stop_event=stop,
                     on_progress=progress.append)
    assert result == {"frames": 0, "lateTicks": 0, "elapsedMs": 0,
                      "interrupted": True, "total": 2}
    assert arm.sync_calls == [] and arm.follow_calls == [] and arm.hold_calls == []
    assert progress == []


def test_hold_targets_latest_measured_q_with_bounded_timeout() -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.7, -0.3], enabled=True, faulted=False)
    plan = _plan(_samples_basic(2))
    progress: list[dict] = []
    arm.follow_hook = lambda a, i, q, dq: setattr(
        state, "q", [0.7, -0.3]) if i == len(arm.follow_calls) else None
    result = _stream(arm, plan, get_state=lambda: state,
                     on_progress=progress.append)
    assert result["frames"] == 11
    assert len(arm.hold_calls) == 1
    q, speed = arm.hold_calls[0]
    assert q == pytest.approx([0.7, -0.3])
    assert speed == tr.TRAJECTORY_HOLD_SPEED == 0.3
    assert arm.hold_timeout_seen == [pytest.approx(2.0)]
    assert arm.move_timeout == 15.0
    hold_progress = [p for p in progress if p["phase"] == "hold"]
    assert len(hold_progress) == 1
    assert hold_progress[0]["current"] == 2
    assert hold_progress[0]["elapsedMs"] == 100


def test_hold_timeout_tolerated_when_stationary_close() -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.2, 0.1], enabled=True, faulted=False)
    plan = _plan(_samples_basic(2))

    def hold(_arm, q, speed):
        state.q = [0.23, 0.1]      # 残差 0.03 <= 0.10
        raise litearm.MotionTimeoutError("未到位")

    arm.hold_hook = hold
    result = _stream(arm, plan, get_state=lambda: state)
    assert result["frames"] == 11
    assert arm.move_timeout == 15.0


@pytest.mark.parametrize("case", ["far", "faulted"])
def test_hold_timeout_far_or_faulted_raises_hold_error(case: str) -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.2, 0.1], enabled=True, faulted=False)
    plan = _plan(_samples_basic(2))

    def hold(_arm, q, speed):
        if case == "far":
            state.q = [0.4, 0.1]
        else:
            state.faulted = True
        raise litearm.MotionTimeoutError("未到位")

    arm.hold_hook = hold
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, get_state=lambda: state)
    err = exc.value
    assert err.stage == "hold"
    assert err.sample_index == 2 and err.sample_total == 2
    assert err.elapsed_ms == 100
    assert isinstance(err.cause, litearm.MotionTimeoutError)
    assert arm.move_timeout == 15.0


def test_hold_non_timeout_error_wraps_and_transport_propagates() -> None:
    arm = FakeArm(n=2)
    plan = _plan(_samples_basic(2))

    def reject(_arm, q, speed):
        raise litearm.CommandRejectedError("拒绝", cmd=1, code=3)

    arm.hold_hook = reject
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan)
    assert exc.value.stage == "hold"
    assert isinstance(exc.value.cause, litearm.CommandRejectedError)
    assert arm.move_timeout == 15.0

    arm2 = FakeArm(n=2)

    def lost(_arm, q, speed):
        raise litearm.TransportError("断了")

    arm2.hold_hook = lost
    with pytest.raises(litearm.TransportError):
        _stream(arm2, plan)
    assert arm2.move_timeout == 15.0


def test_stream_error_skips_hold_and_reports_progress_failure() -> None:
    arm = FakeArm(n=2)
    plan = _plan(_samples_basic(2))
    progress: list[dict] = []

    def follow(_arm, idx, q, dq):
        if idx == 3:
            raise litearm.MotionTimeoutError("流式失败")

    arm.follow_hook = follow
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, on_progress=progress.append)
    err = exc.value
    assert err.stage == "stream"
    assert err.sample_index >= 1
    assert err.sample_total == 2
    assert isinstance(err.cause, litearm.MotionTimeoutError)
    assert "1/2" in str(err) or "2/2" in str(err)
    assert arm.hold_calls == [], "流式失败后不许发保持 (可能掩盖故障)"
    assert not any(p["phase"] == "hold" for p in progress)


def test_stream_transport_error_propagates_unwrapped() -> None:
    arm = FakeArm(n=2)
    plan = _plan(_samples_basic(2))

    def follow(_arm, idx, q, dq):
        raise litearm.TransportError("链路断了")

    arm.follow_hook = follow
    with pytest.raises(litearm.TransportError):
        _stream(arm, plan)
    assert arm.hold_calls == []


def test_fault_during_stream_aborts_without_hold() -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.0, 0.0], enabled=True, faulted=False,
                            fault_detail="J4 overcurrent")
    plan = _plan(_samples_basic(2))

    def follow(_arm, idx, q, dq):
        if idx == 10:
            state.faulted = True

    arm.follow_hook = follow
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, get_state=lambda: state)
    err = exc.value
    assert err.stage == "stream"
    assert err.sample_index == 1
    assert err.sample_total == 2
    assert "故障" in str(err)
    assert arm.hold_calls == []
    assert err.elapsed_ms == 90


def test_stop_mid_stream_breaks_promptly_and_sends_hold() -> None:
    arm = FakeArm(n=2)
    stop = threading.Event()
    plan = _plan([
        {"t": 0.0, "q": [0.0, 0.0], "dq": [0.0, 0.0]},
        {"t": 1.0, "q": [1.0, 1.0], "dq": [0.0, 0.0]},
    ])
    progress: list[dict] = []

    def follow(_arm, idx, q, dq):
        if idx == 5:
            stop.set()

    arm.follow_hook = follow
    result = _stream(arm, plan, stop_event=stop,
                     on_progress=progress.append)
    assert result["frames"] == 5
    assert result["interrupted"] is True
    assert result["total"] == 2
    assert len(arm.hold_calls) == 1, "停止后必须发保持以接管伺服环"
    assert progress[-1]["phase"] == "hold"


# ------------------------------------------------------------------ Session 集成

@pytest.fixture
def replay_session():
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05,
                reconnect=False)
    assert s.connect() is True
    assert _wait(lambda: s.connected)
    # `_commit_link` 先发布 connected 再启动轮询线程；必须等线程真的起来再停，
    # 否则它会晚一步启动并把测试设的 `_state` 盖回假设备的状态 (时有时无)。
    assert _wait(lambda: s._poll_thread is not None)
    s._stop_polling()
    state = SimpleNamespace(q=[0.0] * 7, enabled=True, faulted=False,
                            fault_detail="", cart_busy=False)
    with s._lock:
        s._state = state
    try:
        yield s, state
    finally:
        with s._lock:
            active = s._active_replay
        if active is not None:
            active.cancel.set()
        s._trajectory_clock = None
        s._trajectory_sleep = None
        s._trajectory_stop_wait_s = None
        s.close()


def _install_session_arm(monkeypatch, s, *, on_follow=None):
    arm = s._arm
    calls = {"sync": [], "follow": [], "hold": []}

    def sync(q, speed=1.0):
        calls["sync"].append(
            (list(q), speed, getattr(arm, "move_timeout", None)))

    def hold(q, speed=1.0):
        calls["hold"].append(
            (list(q), speed, getattr(arm, "move_timeout", None)))

    def follow(q, dq, kp, kd):
        calls["follow"].append(
            (list(q), list(dq), list(kp), list(kd)))
        if on_follow is not None:
            on_follow(len(calls["follow"]), q, dq)

    monkeypatch.setattr(arm, "movej_sync", sync)
    monkeypatch.setattr(arm, "movej", hold)
    monkeypatch.setattr(arm, "joint_follow", follow)
    return arm, calls


def _session_samples(n: int = 7, duration: float = 0.02):
    return [
        {"t": 0.0, "q": [0.0] * n, "dq": [1.0] * n},
        {"t": duration / 2, "q": [0.1] * n, "dq": [1.0] * n},
        {"t": duration, "q": [0.2] * n, "dq": [1.0] * n},
    ]


def test_command_registrations() -> None:
    assert "trajectory_replay" in COMMANDS
    assert "trajectory_stop" in COMMANDS
    assert "回放" in COMMANDS["trajectory_replay"]
    assert COMMANDS["trajectory_stop"]
    assert "trajectory_replay" in MOTION_COMMANDS
    assert "trajectory_stop" in TAKEOVER_COMMANDS
    assert "trajectory_stop" not in MOTION_COMMANDS
    assert "trajectory_replay" not in TAKEOVER_COMMANDS


def test_session_replay_streams_and_broadcasts_progress(
        replay_session, monkeypatch) -> None:
    s, state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    events: list[dict] = []
    s.add_listener(events.append)
    _, calls = _install_session_arm(monkeypatch, s)
    samples = _session_samples()
    monkeypatch.setattr(s._arm, "movej", lambda q, speed=1.0: calls["hold"].append(
        (list(q), speed, s._arm.move_timeout)))

    result = s.execute("trajectory_replay", {"samples": samples})
    assert set(result) == {"frames", "lateTicks", "elapsedMs",
                          "interrupted", "total"}
    assert result["frames"] == 3
    assert result["total"] == 3
    assert result["interrupted"] is False
    assert isinstance(result["elapsedMs"], int) and result["elapsedMs"] >= 0
    assert isinstance(result["lateTicks"], int)
    assert len(calls["sync"]) == 1
    assert calls["sync"][0][0] == [0.0] * 7
    assert calls["sync"][0][1] == 0.5
    assert len(calls["hold"]) == 1
    assert calls["hold"][0][0] == [0.0] * 7
    assert calls["hold"][0][1] == 0.3
    assert calls["hold"][0][2] == pytest.approx(2.0)
    assert len(calls["follow"]) == 3
    for idx, expected in enumerate((0.0, 0.1, 0.2)):
        q, dq, kp, kd = calls["follow"][idx]
        assert q == pytest.approx([expected] * 7)
        assert dq == pytest.approx([1.0] * 7)
        assert kp == [30.0] * 7 and kd == [1.0] * 7
    progress = [e for e in events if e.get("t") == "trajectory_progress"]
    assert progress
    assert progress[0]["phase"] == "approach"
    assert progress[-1]["phase"] == "hold"
    for frame in progress:
        assert set(frame) == {"t", "phase", "current", "total",
                              "elapsedMs", "durationMs"}
        assert frame["total"] == 3
        assert frame["durationMs"] == 20
        assert 1 <= frame["current"] <= 3
        assert 0 <= frame["elapsedMs"] <= 20
    assert progress[-1]["current"] == 3
    assert progress[-1]["elapsedMs"] == 20
    assert s.motion_in_flight() is False
    assert s._arm.move_timeout == 15.0
    assert state.q == [0.0] * 7


def test_session_replay_validates_before_any_hardware_call(
        replay_session, monkeypatch) -> None:
    s, _state = replay_session
    arm = s._arm
    calls: list[str] = []

    def boom(*a, **k):
        calls.append("called")
        raise AssertionError("非法参数不该下发到 SDK")

    monkeypatch.setattr(arm, "movej_sync", boom)
    monkeypatch.setattr(arm, "movej", boom)
    monkeypatch.setattr(arm, "joint_follow", boom)
    bad_payloads = [
        {},
        {"samples": []},
        {"samples": [{"t": 0.0, "q": [0.0] * 7, "dq": [0.0] * 7}]},
        {"samples": [{"t": 0.0, "q": [0.0] * 7, "dq": [0.0] * 7},
                     {"t": 0.0, "q": [0.0] * 7, "dq": [0.0] * 7}]},
        {"samples": [{"t": 0.0, "q": [float("nan")] * 7, "dq": [0.0] * 7},
                     {"t": 0.1, "q": [0.0] * 7, "dq": [0.0] * 7}]},
        # 关节数与 arm.n=7 不一致
        {"samples": [{"t": 0.0, "q": [0.0] * 6, "dq": [0.0] * 6},
                     {"t": 0.1, "q": [0.0] * 6, "dq": [0.0] * 6}]},
        {"samples": _session_samples(),
         "speed": 1.5},
        {"samples": _session_samples(),
         "speed": 2.5},
        {"samples": _session_samples(), "speed": True},
    ]
    for params in bad_payloads:
        with pytest.raises(ValueError):
            s.execute("trajectory_replay", params)
    assert calls == []
    assert s.motion_in_flight() is False


@pytest.mark.parametrize("make_state,needle", [
    (lambda: SimpleNamespace(q=[0.0] * 7, enabled=False, faulted=False,
                             fault_detail=""), "未使能"),
    (lambda: SimpleNamespace(q=[0.0] * 7, enabled=True, faulted=True,
                             fault_detail="FAULT"), "故障"),
])
def test_session_replay_preconditions_reject_bad_state(
        replay_session, monkeypatch, make_state, needle) -> None:
    s, _state = replay_session
    arm, calls = _install_session_arm(monkeypatch, s)
    with s._lock:
        s._state = make_state()
    with pytest.raises(TrajectoryReplayError) as exc:
        s.execute("trajectory_replay", {"samples": _session_samples()})
    err = exc.value
    assert err.stage == "precondition"
    assert err.sample_index == 1
    assert err.sample_total == 3
    assert err.elapsed_ms == 0
    assert needle in str(err)
    assert calls == {"sync": [], "follow": [], "hold": []}
    assert s.motion_in_flight() is False


def test_session_replay_precondition_rejects_zero_gravity(
        replay_session, monkeypatch) -> None:
    s, state = replay_session
    arm, calls = _install_session_arm(monkeypatch, s)
    s._zero_g_since = time.monotonic()
    try:
        with pytest.raises(TrajectoryReplayError) as exc:
            s.execute("trajectory_replay", {"samples": _session_samples()})
        err = exc.value
        assert err.stage == "precondition"
        assert err.sample_total == 3
        assert "零重力" in str(err)
        assert calls == {"sync": [], "follow": [], "hold": []}

        # SDK 暴露 ZeroGActiveError 时优先用它
        class DummyZeroG(Exception):
            pass

        monkeypatch.setattr(litearm, "ZeroGActiveError", DummyZeroG,
                            raising=False)
        with pytest.raises(DummyZeroG):
            s.execute("trajectory_replay", {"samples": _session_samples()})
    finally:
        s._zero_g_since = None


def test_session_rejects_other_motions_while_replay_active_and_stops(
        replay_session, monkeypatch) -> None:
    s, _state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    started = threading.Event()
    release = threading.Event()

    def on_follow(idx, q, dq):
        if idx == 1:
            started.set()
            assert release.wait(5.0)

    _arm, calls = _install_session_arm(monkeypatch, s, on_follow=on_follow)
    samples = [
        {"t": 0.0, "q": [0.0] * 7, "dq": [0.0] * 7},
        {"t": 1.0, "q": [0.1] * 7, "dq": [0.0] * 7},
    ]
    replay_errors: list[BaseException] = []
    replay_result: list = []

    def run_replay():
        try:
            replay_result.append(
                s.execute("trajectory_replay", {"samples": samples}))
        except BaseException as exc:  # noqa: BLE001
            replay_errors.append(exc)

    replay_thread = threading.Thread(target=run_replay)
    replay_thread.start()
    try:
        assert started.wait(5.0), "回放没进入流式阶段"
        assert _wait(lambda: s.motion_in_flight())
        for method, params in (
            ("movej", {"q": [0.1] * 7}),
            ("movej", {"q": [0.1] * 7, "supersede": True}),
            ("movej_sync", {"q": [0.1] * 7, "supersede": True}),
            ("movel", {"pose": [0.3, 0.0, 0.4, 0.0, 0.0, 0.0]}),
            ("trajectory_replay", {"samples": samples}),
            ("stop_jog", {}),
        ):
            with pytest.raises(MotionBusyError):
                s.execute(method, params)

        stop_result: list = []

        def run_stop():
            try:
                stop_result.append(s.execute("trajectory_stop", {}))
            except BaseException as exc:  # noqa: BLE001
                stop_result.append(exc)

        stop_thread = threading.Thread(target=run_stop)
        stop_thread.start()
        with s._lock:
            active = s._active_replay
        assert active is not None
        assert _wait(lambda: active.cancel.is_set(), 2.0), \
            "trajectory_stop 没有立刻置取消事件"
        assert stop_thread.is_alive(), "stop 必须等回放真正收尾后才返回"
        release.set()
        stop_thread.join(5.0)
        replay_thread.join(5.0)
        assert not stop_thread.is_alive()
        assert not replay_thread.is_alive()
        assert stop_result == [{"stopped": True}]
        assert replay_errors == []
        assert len(calls["sync"]) == 1
        assert len(calls["follow"]) == 1
        assert len(calls["hold"]) == 1, "停止后必须发保持 movej"
        assert replay_result and replay_result[0]["interrupted"] is True
        assert replay_result[0]["frames"] == 1
        assert s.motion_in_flight() is False
    finally:
        release.set()
        replay_thread.join(5.0)


def test_session_stop_before_approach_skips_all_motion(
        replay_session, monkeypatch) -> None:
    """回放还在排队时收到 stop ⇒ 不接近、不流式、不保持, 只回 interrupted。"""
    s, _state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    _arm, calls = _install_session_arm(monkeypatch, s)
    blocker_started = threading.Event()
    blocker_release = threading.Event()

    def slow_set_payload(mass, com):
        blocker_started.set()
        assert blocker_release.wait(5.0)

    monkeypatch.setattr(s._arm, "set_payload", slow_set_payload)
    blocker = threading.Thread(
        target=lambda: s.execute("set_payload",
                                 {"mass": 1.0, "com": [0.0, 0.0, 0.0]}))
    blocker.start()
    try:
        assert blocker_started.wait(2.0)
        samples = _session_samples()
        replay_result: list = []
        replay_thread = threading.Thread(
            target=lambda: replay_result.append(
                s.execute("trajectory_replay", {"samples": samples})))
        replay_thread.start()
        assert _wait(lambda: s._active_replay is not None, 2.0)
        stop_result: list = []

        def run_stop():
            try:
                stop_result.append(s.execute("trajectory_stop", {}))
            except BaseException as exc:  # noqa: BLE001
                stop_result.append(exc)

        stop_thread = threading.Thread(target=run_stop)
        stop_thread.start()
        with s._lock:
            active = s._active_replay
        assert active is not None
        assert _wait(lambda: active.cancel.is_set(), 2.0)
        blocker_release.set()
        stop_thread.join(5.0)
        replay_thread.join(5.0)
        assert stop_result == [{"stopped": True}]
        assert replay_result and replay_result[0]["frames"] == 0
        assert replay_result[0]["interrupted"] is True
        assert replay_result[0]["total"] == 3
        assert calls == {"sync": [], "follow": [], "hold": []}
        assert s.motion_in_flight() is False
    finally:
        blocker_release.set()
        blocker.join(5.0)


def test_trajectory_stop_without_active_replay_returns_false(
        replay_session, monkeypatch) -> None:
    s, _state = replay_session
    _install_session_arm(monkeypatch, s)
    assert s.execute("trajectory_stop", {}) == {"stopped": False}


def test_trajectory_stop_timeout_raises_serializable_error(
        replay_session, monkeypatch) -> None:
    s, _state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    started = threading.Event()
    release = threading.Event()

    def on_follow(idx, q, dq):
        started.set()
        assert release.wait(5.0)

    _arm, _calls = _install_session_arm(monkeypatch, s, on_follow=on_follow)
    samples = [
        {"t": 0.0, "q": [0.0] * 7, "dq": [0.0] * 7},
        {"t": 1.0, "q": [0.1] * 7, "dq": [0.0] * 7},
    ]
    replay_errors: list[BaseException] = []

    def run_replay():
        try:
            s.execute("trajectory_replay", {"samples": samples})
        except BaseException as exc:  # noqa: BLE001
            replay_errors.append(exc)

    replay_thread = threading.Thread(target=run_replay)
    replay_thread.start()
    try:
        assert started.wait(5.0)
        s._trajectory_stop_wait_s = 0.05
        t0 = time.monotonic()
        with pytest.raises(TrajectoryReplayError) as exc:
            s.execute("trajectory_stop", {})
        assert time.monotonic() - t0 < 1.0
        err = exc.value
        assert err.stage == "stop"
        assert err.sample_index == 1
        assert err.sample_total == 2
        assert err.elapsed_ms == 0
        wire = error_to_dict(err, method="trajectory_stop")
        assert wire["kind"] == "TrajectoryReplayError"
        assert wire["stage"] == "stop"
        assert wire["sampleIndex"] == 1
        assert wire["sampleTotal"] == 2
        assert wire["elapsedMs"] == 0
        assert "causeKind" not in wire
    finally:
        release.set()
        replay_thread.join(5.0)
    assert not replay_thread.is_alive()
    assert replay_errors == []
    assert s.motion_in_flight() is False


def test_disconnect_cancels_active_replay_promptly(
        replay_session, monkeypatch) -> None:
    s, _state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    started = threading.Event()
    release = threading.Event()

    def on_follow(idx, q, dq):
        if idx == 1:
            started.set()
            assert release.wait(5.0)

    _arm, _calls = _install_session_arm(monkeypatch, s, on_follow=on_follow)
    samples = [
        {"t": 0.0, "q": [0.0] * 7, "dq": [0.0] * 7},
        {"t": 1.0, "q": [0.1] * 7, "dq": [0.0] * 7},
    ]
    errors: list[BaseException] = []

    def run_replay():
        try:
            s.execute("trajectory_replay", {"samples": samples})
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    replay_thread = threading.Thread(target=run_replay)
    replay_thread.start()
    try:
        assert started.wait(5.0)
        with s._lock:
            active = s._active_replay
        assert active is not None
        t0 = time.monotonic()
        s.disconnect()
        assert active.cancel.is_set()
        release.set()
        replay_thread.join(2.0)
        assert not replay_thread.is_alive(), "disconnect 后回放没有及时收尾"
        assert time.monotonic() - t0 < 2.0
    finally:
        release.set()
        replay_thread.join(5.0)
    assert errors == []
    assert s._active_replay is None
    assert s.motion_in_flight() is False


def test_session_replay_transport_error_is_not_wrapped(
        replay_session, monkeypatch) -> None:
    s, _state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    _arm, calls = _install_session_arm(monkeypatch, s)
    monkeypatch.setattr(
        s._arm, "joint_follow",
        lambda q, dq, kp, kd: (_ for _ in ()).throw(
            litearm.TransportError("链路断了")))
    lost: list[str] = []
    monkeypatch.setattr(
        s, "_note_link_lost",
        lambda arm, reason: lost.append(reason) or True)
    with pytest.raises(litearm.TransportError):
        s.execute("trajectory_replay",
                  {"samples": _session_samples(duration=0.02)})
    assert lost and "trajectory_replay" in lost[0]
    assert calls["hold"] == []
    assert s.motion_in_flight() is False


# ------------------------------------------------------------------ 夹爪事件

class FakeGripper:
    """A scripted gripper session for replay event tests.

    State transitions are driven by the injected ``FakeClock`` so the replay
    wait loop can be exercised deterministically without sleeping.  Commands
    are queued like the real session: ``execute`` only records them; the worker
    applies them at ``ack_delay`` and publishes the outcome frame at
    ``ack_delay + frame_delay``.  ``applied_commands`` / ``frame_seq`` mirror
    the real GripperSession counters that let the wait loop require a frame
    newer than the command.
    """

    def __init__(self, clock, *, state=None, connected=True, enabled=True,
                 estopped=False, ack_delay=0.02, frame_delay=0.02,
                 grasp_outcome="grasp_ok", open_outcome="open_ok",
                 on_poll=None, reject=None):
        self.clock = clock
        self._connected = bool(connected)
        self._enabled = bool(enabled)
        self._estopped = bool(estopped)
        base = {
            "state": "holding", "grasped": False, "enabled": bool(enabled),
            "errorCode": 1, "gate": "READY", "gateReason": "实测标定",
        }
        if state:
            base.update(state)
        self._state = base
        self.calls: list = []
        self.stop_calls = 0
        self.listeners: list = []
        self.ack_delay = float(ack_delay)
        self.frame_delay = float(frame_delay)
        self.grasp_outcome = grasp_outcome
        self.open_outcome = open_outcome
        self.on_poll = on_poll
        self.reject = reject
        self._applied = 0
        self._frames = 0
        self._pending = None
        self._polls = 0

    # -- adapter surface --
    def connected(self) -> bool:
        return self._connected

    def enabled(self) -> bool:
        return self._enabled

    def estopped(self) -> bool:
        return self._estopped

    def add_listener(self, cb) -> None:
        self.listeners.append(cb)

    def remove_listener(self, cb) -> None:
        try:
            self.listeners.remove(cb)
        except ValueError:
            pass

    def applied_commands(self) -> int:
        self._advance()
        return self._applied

    def frame_seq(self) -> int:
        self._advance()
        return self._frames

    def state(self):
        self._advance()
        if self.on_poll is not None and self._pending is not None:
            self.on_poll(self._polls)
        self._polls += 1
        return dict(self._state)

    def _emit(self, frame: dict) -> None:
        for cb in list(self.listeners):
            try:
                cb(frame)
            except Exception:  # noqa: BLE001
                pass

    def _set_state(self, **changes) -> None:
        self._state = {**self._state, **changes}
        if "enabled" in changes:
            self._enabled = bool(changes["enabled"])

    def execute(self, method: str, params=None):
        params = dict(params or {})
        self.calls.append((method, params))
        if method == "gripper.stop":
            self.stop_calls += 1
            self._estopped = True
            self._set_state(state="stopped", enabled=False, grasped=False)
            return {"ok": True}
        if self.reject is not None:
            raise self.reject
        if method not in ("gripper.grasp", "gripper.open"):
            raise AssertionError(f"unexpected gripper command {method}")
        now = self.clock()
        outcome = (self.grasp_outcome if method == "gripper.grasp"
                   else self.open_outcome)
        self._polls = 0
        self._pending = {
            "method": method, "params": params,
            "ack_at": now + self.ack_delay,
            "frame_at": now + self.ack_delay + self.frame_delay,
            "acked": False, "fired": False, "outcome": outcome,
        }
        return {"ok": True}

    def _advance(self) -> None:
        pending = self._pending
        if pending is None:
            return
        now = self.clock()
        if not pending["acked"] and now >= pending["ack_at"]:
            pending["acked"] = True
            self._applied += 1
            if pending["outcome"] != "never":
                self._set_state(state="moving", grasped=False)
        if (pending["acked"] and not pending["fired"]
                and pending["outcome"] != "never"
                and now >= pending["frame_at"]):
            pending["fired"] = True
            self._frames += 1
            self._fire(pending)
            self._pending = None

    def _fire(self, pending: dict) -> None:
        outcome = pending["outcome"]
        if outcome == "grasp_ok":
            self._set_state(state="grasping", grasped=True, enabled=True)
        elif outcome == "open_ok":
            self._set_state(state="holding", grasped=False, enabled=True)
        elif outcome == "grasp_fail_settle":
            self._set_state(state="holding", grasped=False, enabled=True)
        elif outcome == "fault":
            self._set_state(state="fault", grasped=False, errorCode=9)
        elif outcome == "estopped":
            self._estopped = True
            self._set_state(state="stopped", grasped=False)
        elif outcome == "disconnect":
            self._connected = False
        elif outcome == "alert":
            self._emit({
                "t": "gripper_alert", "level": "warn",
                "text": "「夹取」被拒绝：标定未就绪",
                "kind": "GripperCalibrationError",
            })
        else:  # pragma: no cover - test typo guard
            raise AssertionError(f"unknown outcome {outcome}")


def _event_samples(n: int = 2, duration: float = 0.2):
    return [
        {"t": 0.0, "q": [0.0] * n, "dq": [0.0] * n},
        {"t": duration / 2, "q": [0.1] * n, "dq": [1.0] * n},
        {"t": duration, "q": [0.2] * n, "dq": [1.0] * n},
    ]


def _event_plan(events, samples=None, speed: float = 1.0):
    return tr.validate_trajectory_params({
        "samples": samples if samples is not None else _event_samples(),
        "speed": speed,
        "events": events,
    })


def test_validation_events_are_normalised_and_bounded() -> None:
    plan = _event_plan([
        {"sampleIndex": 2, "action": "release"},
        {"sampleIndex": 1, "action": "grasp", "forceN": 12.5},
    ])
    assert [(e.sample_index, e.action, e.force_n) for e in plan.events] == [
        (1, "grasp", 12.5), (2, "release", None),
    ]
    # Boundaries 0 and 40 N are accepted; empty events are the motion-only case.
    assert _event_plan([
        {"sampleIndex": 0, "action": "grasp", "forceN": 0},
        {"sampleIndex": 1, "action": "grasp", "forceN": 40},
    ]).events[0].force_n == 0.0
    assert tr.validate_trajectory_params({
        "samples": _samples_basic(), "events": [],
    }).events == ()


@pytest.mark.parametrize("events", [
    "nope",
    [None],
    [{"sampleIndex": 0, "action": "pinch", "forceN": 10}],
    [{"sampleIndex": -1, "action": "grasp", "forceN": 10}],
    [{"sampleIndex": 2, "action": "grasp", "forceN": 10}],      # 2 samples -> 0..1
    [{"sampleIndex": True, "action": "grasp", "forceN": 10}],
    [{"sampleIndex": 0.0, "action": "grasp", "forceN": 10}],
    [{"sampleIndex": "0", "action": "grasp", "forceN": 10}],
    [{"sampleIndex": 0, "action": "grasp"}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": None}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": -0.1}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": 40.1}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": float("nan")}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": float("inf")}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": True}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": "20"}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": 10 ** 400}],
    [{"sampleIndex": 0, "action": "release", "forceN": 10}],
])
def test_validation_rejects_bad_events(events) -> None:
    with pytest.raises(ValueError):
        tr.validate_trajectory_params(
            {"samples": _samples_basic(), "events": events})


def test_precondition_refuses_events_without_gripper_before_motion() -> None:
    arm = FakeArm(n=2)
    plan = _event_plan([{"sampleIndex": 1, "action": "grasp", "forceN": 20}])
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan)
    err = exc.value
    assert err.stage == "precondition"
    assert err.event_index == 1 and err.event_total == 1
    assert err.event_action == "grasp" and err.event_force_n == 20.0
    assert err.sample_index == 2 and err.sample_total == 3
    assert "夹爪" in str(err)
    assert arm.sync_calls == [] and arm.follow_calls == [] and arm.hold_calls == []


@pytest.mark.parametrize("kwargs,needle", [
    ({"connected": False}, "连接"),
    ({"estopped": True, "state": {"state": "stopped"}}, "急停"),
    ({"enabled": False, "state": {"enabled": False}}, "失能"),
    ({"state": {"state": "fault", "errorCode": 9}}, "故障"),
    ({"state": {"gate": "TEMPLATE", "gateReason": "标称模板"}}, "标定"),
    ({"state": {"gate": None, "gateReason": ""}}, "标定"),
    ({"state": {"gate": "", "gateReason": ""}}, "标定"),
])
def test_precondition_refuses_unready_gripper_for_grasp(kwargs, needle) -> None:
    clock = FakeClock()
    fake = FakeGripper(clock, **kwargs)
    arm = FakeArm(n=2)
    plan = _event_plan([{"sampleIndex": 1, "action": "grasp", "forceN": 20}])
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, gripper=fake, clock=clock)
    err = exc.value
    assert err.stage == "precondition"
    assert needle in str(err)
    assert arm.sync_calls == [] and arm.follow_calls == [] and arm.hold_calls == []
    assert fake.calls == []


def test_precondition_refuses_missing_gate_for_release_too() -> None:
    clock = FakeClock()
    fake = FakeGripper(clock, state={"gate": None})
    arm = FakeArm(n=2)
    plan = _event_plan([{"sampleIndex": 1, "action": "release"}])
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, gripper=fake, clock=clock)
    assert exc.value.stage == "precondition"
    assert "标定" in str(exc.value)
    assert arm.follow_calls == [] and fake.calls == []


def test_release_event_runs_on_template_gate_and_uses_open() -> None:
    clock = FakeClock()
    fake = FakeGripper(
        clock, state={"gate": "TEMPLATE", "gateReason": "标称模板"},
        grasp_outcome="grasp_ok", open_outcome="open_ok")
    arm = FakeArm(n=2)
    plan = _event_plan([{"sampleIndex": 1, "action": "release"}])
    result = _stream(arm, plan, gripper=fake, clock=clock)
    assert result["interrupted"] is False
    assert fake.calls == [("gripper.open", {})]
    assert fake.stop_calls == 0


def test_events_execute_in_order_and_wait_before_continuing_stream() -> None:
    clock = FakeClock()
    events_log: list = []
    fake = FakeGripper(clock, ack_delay=0.02, frame_delay=0.02)
    arm = FakeArm(n=2)

    original_execute = fake.execute

    def execute(method, params=None):
        events_log.append(("gripper", method, dict(params or {})))
        return original_execute(method, params)

    fake.execute = execute
    follow_log: list = []

    def follow(a, idx, q, dq):
        follow_log.append((len(arm.follow_calls), list(q), list(dq)))
        events_log.append(("follow", len(arm.follow_calls), list(dq)))

    arm.follow_hook = follow
    progress: list[dict] = []
    plan = _event_plan([
        {"sampleIndex": 1, "action": "grasp", "forceN": 20},
        {"sampleIndex": 2, "action": "release"},
    ])
    result = _stream(arm, plan, gripper=fake, clock=clock,
                     on_progress=progress.append)

    assert result["interrupted"] is False
    assert result["frames"] == 21          # only trajectory ticks, not hold ticks
    assert result["total"] == 3
    grasp_calls = [c for c in fake.calls if c[0] == "gripper.grasp"]
    open_calls = [c for c in fake.calls if c[0] == "gripper.open"]
    assert grasp_calls == [("gripper.grasp", {"forceN": 20.0})]
    assert open_calls == [("gripper.open", {})]
    # grasp is issued before release.
    grasp_pos = next(i for i, e in enumerate(events_log)
                     if e[0] == "gripper" and e[1] == "gripper.grasp")
    open_pos = next(i for i, e in enumerate(events_log)
                    if e[0] == "gripper" and e[1] == "gripper.open")
    assert grasp_pos < open_pos
    # Between the grasp command and its outcome, every arm follow is a hold at
    # sample 1's pose with zero velocity; the trajectory only resumes afterwards.
    after_grasp = events_log[grasp_pos + 1:open_pos]
    first_resume = next(
        i for i, entry in enumerate(after_grasp)
        if entry[0] == "follow" and entry[2] != [0.0, 0.0])
    holds = [e for e in after_grasp[:first_resume] if e[0] == "follow"]
    assert holds, "等待夹爪期间必须持续 joint_follow 保持机械臂伺服环"
    assert all(e[2] == [0.0, 0.0] for e in holds)
    for _, follow_index, _dq in holds:
        _count, q_hold, _ = follow_log[follow_index - 1]
        assert q_hold == [0.1, 0.1]
    # Release happens on the last sample; all follow calls after it are holds.
    after_open = [e for e in events_log[open_pos + 1:] if e[0] == "follow"]
    assert after_open, "等待放开完成期间也要保持机械臂伺服环"
    assert all(e[2] == [0.0, 0.0] for e in after_open)
    for _, follow_index, _dq in after_open:
        _count, q_hold, _ = follow_log[follow_index - 1]
        assert q_hold == [0.2, 0.2]
    # Release similarly pauses the trajectory before the final sample.
    assert any(p["phase"] == "gripper" and p.get("eventIndex") == 1
               and p.get("eventAction") == "grasp"
               and p.get("eventForceN") == 20.0
               for p in progress)
    assert any(p["phase"] == "gripper" and p.get("eventIndex") == 2
               and p.get("eventAction") == "release"
               and "eventForceN" not in p
               for p in progress)
    # Both events complete before the final hold movej.
    assert len(arm.hold_calls) == 1


@pytest.mark.parametrize("outcome,needle,cause_kind,stops", [
    ("fault", "故障", "GripperFaultActiveError", 0),
    ("estopped", "急停", "GripperEstoppedError", 0),
    ("disconnect", "连接", "GripperNotConnectedError", 0),
    ("grasp_fail_settle", "夹取失败", None, 0),
    ("alert", "被拒绝", "GripperCalibrationError", 1),
])
def test_gripper_event_abort_paths_report_structured_error(
        outcome, needle, cause_kind, stops) -> None:
    clock = FakeClock()
    fake = FakeGripper(clock, grasp_outcome=outcome)
    arm = FakeArm(n=2)
    plan = _event_plan([{"sampleIndex": 1, "action": "grasp", "forceN": 15}])
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, gripper=fake, clock=clock)
    err = exc.value
    assert err.stage == "gripper"
    assert err.sample_index == 2 and err.sample_total == 3
    assert err.event_index == 1 and err.event_total == 1
    assert err.event_action == "grasp" and err.event_force_n == 15.0
    assert needle in str(err)
    if cause_kind is None:
        assert err.cause is None
    else:
        assert type(err.cause).__name__ == cause_kind
    assert fake.stop_calls == stops
    assert err.gripper_stopped is (stops == 1)
    wire = error_to_dict(err, method="trajectory_replay")
    assert wire["stage"] == "gripper"
    assert wire["eventIndex"] == 1 and wire["eventTotal"] == 1
    assert wire["eventAction"] == "grasp"
    assert wire["eventForceN"] == 15.0
    assert wire["sampleIndex"] == 2 and wire["sampleTotal"] == 3
    if stops:
        assert "急停" in str(err)
        assert wire["gripperStopped"] is True
    else:
        assert "gripperStopped" not in wire
    # The arm was stationary at the event point; a healthy arm still gets hold.
    assert len(arm.hold_calls) == 1


def test_zero_force_grasp_completes_as_plain_close() -> None:
    clock = FakeClock()
    fake = FakeGripper(clock, grasp_outcome="grasp_fail_settle")
    arm = FakeArm(n=2)
    plan = _event_plan([{"sampleIndex": 1, "action": "grasp", "forceN": 0}])
    result = _stream(arm, plan, gripper=fake, clock=clock)
    assert result["interrupted"] is False
    assert fake.calls == [("gripper.grasp", {"forceN": 0.0})]
    assert fake.stop_calls == 0


def test_gripper_event_holds_last_sent_interpolated_pose() -> None:
    clock = FakeClock()
    fake = FakeGripper(clock)
    arm = FakeArm(n=2)
    samples = [
        {"t": 0.0, "q": [0.0, 0.0], "dq": [0.0, 0.0]},
        {"t": 0.0123, "q": [0.123, 0.123], "dq": [1.0, 1.0]},
        {"t": 0.1, "q": [1.0, 1.0], "dq": [1.0, 1.0]},
    ]
    plan = _event_plan([{"sampleIndex": 1, "action": "grasp", "forceN": 10}],
                       samples=samples)
    # Event fires on the tick at t=0.02 (first tick whose sample index reaches
    # sample 1); the hold must repeat that tick's interpolated target, not the
    # recorded sample-1 q.
    expected = list(plan.trajectory.sample_at(0.02).q)
    assert expected != [0.123, 0.123]
    _stream(arm, plan, gripper=fake, clock=clock)
    calls_after = arm.follow_calls[3:]
    first_resume = next(
        i for i, call in enumerate(calls_after) if call[1] != [0.0, 0.0])
    hold_calls = calls_after[:first_resume]
    assert hold_calls, "等待夹爪期间应持续保持机械臂"
    assert all(q == pytest.approx(expected) for q, _dq, _kp, _kd in hold_calls)
    assert all(dq == [0.0, 0.0] for _q, dq, _kp, _kd in hold_calls)


def test_gripper_event_timeout_aborts_and_stops_gripper() -> None:
    clock = FakeClock()
    fake = FakeGripper(clock, grasp_outcome="never")
    arm = FakeArm(n=2)
    plan = _event_plan([{"sampleIndex": 1, "action": "grasp", "forceN": 10}])
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, gripper=fake, clock=clock,
                gripper_event_timeout_s=0.2)
    err = exc.value
    assert err.stage == "gripper"
    assert "超时" in str(err)
    assert "急停" in str(err)
    assert err.event_index == 1 and err.event_force_n == 10.0
    assert err.gripper_stopped is True
    assert error_to_dict(err)["gripperStopped"] is True
    assert fake.stop_calls == 1


def test_arm_fault_during_gripper_wait_aborts_without_hold() -> None:
    clock = FakeClock()
    arm_state = SimpleNamespace(q=[0.1, 0.1], enabled=True, faulted=False,
                                fault_detail="J4 overcurrent")
    fake = FakeGripper(clock, grasp_outcome="never")

    def on_poll(count):
        if count >= 3:
            arm_state.faulted = True

    fake.on_poll = on_poll
    arm = FakeArm(n=2)
    plan = _event_plan([{"sampleIndex": 1, "action": "grasp", "forceN": 10}])
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, gripper=fake, clock=clock,
                get_state=lambda: arm_state, gripper_event_timeout_s=2.0)
    err = exc.value
    assert err.stage == "gripper"
    assert "机械臂故障" in str(err) and "J4 overcurrent" in str(err)
    assert "急停" in str(err)
    assert err.event_index == 1
    assert err.gripper_stopped is True
    assert fake.stop_calls == 1
    assert arm.hold_calls == []


def test_arm_disable_during_gripper_wait_aborts_and_skips_hold() -> None:
    clock = FakeClock()
    arm_state = SimpleNamespace(q=[0.1, 0.1], enabled=True, faulted=False,
                                fault_detail="")
    fake = FakeGripper(clock, grasp_outcome="never")

    def on_poll(count):
        if count >= 3:
            arm_state.enabled = False

    fake.on_poll = on_poll
    arm = FakeArm(n=2)
    plan = _event_plan([{"sampleIndex": 1, "action": "grasp", "forceN": 10}])
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, gripper=fake, clock=clock,
                get_state=lambda: arm_state, gripper_event_timeout_s=2.0)
    err = exc.value
    assert err.stage == "gripper"
    assert "失能" in str(err)
    assert "急停" in str(err)
    assert err.gripper_stopped is True
    assert fake.stop_calls == 1
    assert arm.hold_calls == []


def test_gripper_stop_before_next_event_aborts_during_stream() -> None:
    clock = FakeClock()
    fake = FakeGripper(clock, grasp_outcome="never")
    arm = FakeArm(n=2)

    def follow(a, idx, q, dq):
        if idx == 5:
            fake._set_state(state="fault", errorCode=9)

    arm.follow_hook = follow
    plan = _event_plan([{"sampleIndex": 2, "action": "grasp", "forceN": 10}])
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, gripper=fake, clock=clock)
    err = exc.value
    assert err.stage == "gripper"
    assert err.event_index == 1 and err.event_action == "grasp"
    assert "夹爪不可用" in str(err)
    assert fake.calls == []


def test_trajectory_stop_during_gripper_wait_returns_promptly() -> None:
    clock = FakeClock()
    stop = threading.Event()
    fake = FakeGripper(clock, grasp_outcome="never")

    def on_poll(count):
        if count >= 3:
            stop.set()

    fake.on_poll = on_poll
    arm = FakeArm(n=2)
    plan = _event_plan([
        {"sampleIndex": 1, "action": "grasp", "forceN": 10},
        {"sampleIndex": 2, "action": "release"},
    ])
    progress: list[dict] = []
    result = _stream(arm, plan, gripper=fake, clock=clock,
                     stop_event=stop, on_progress=progress.append,
                     gripper_event_timeout_s=30.0)
    assert result["interrupted"] is True
    assert result["gripperStopped"] is True
    assert fake.stop_calls == 1
    assert [c for c in fake.calls if c[0] == "gripper.open"] == []
    assert len(arm.hold_calls) == 1
    assert any(p["phase"] == "gripper" for p in progress)


def test_stop_before_event_does_not_execute_gripper_command() -> None:
    clock = FakeClock()
    stop = threading.Event()
    fake = FakeGripper(clock)
    arm = FakeArm(n=2)

    def follow(a, idx, q, dq):
        if idx == 3:
            stop.set()

    arm.follow_hook = follow
    plan = _event_plan([{"sampleIndex": 1, "action": "grasp", "forceN": 10}])
    result = _stream(arm, plan, gripper=fake, clock=clock, stop_event=stop)
    assert result["interrupted"] is True
    assert fake.calls == []
    assert len(arm.hold_calls) == 1


def test_session_replay_with_gripper_events_uses_injected_gripper(
        replay_session, monkeypatch) -> None:
    s, _state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    fake = FakeGripper(clock)
    s.set_gripper(fake)
    events: list[dict] = []
    s.add_listener(events.append)
    _arm, calls = _install_session_arm(monkeypatch, s)
    result = s.execute("trajectory_replay", {
        "samples": _session_samples(),
        "events": [
            {"sampleIndex": 1, "action": "grasp", "forceN": 20},
            {"sampleIndex": 2, "action": "release"},
        ],
    })
    assert result["interrupted"] is False
    assert [c[0] for c in fake.calls] == ["gripper.grasp", "gripper.open"]
    assert fake.calls[0][1] == {"forceN": 20.0}
    assert any(e.get("t") == "trajectory_progress"
               and e.get("phase") == "gripper" and e.get("eventIndex") == 1
               for e in events)
    assert len(calls["sync"]) == 1 and len(calls["hold"]) == 1
    assert s.motion_in_flight() is False


def test_session_replay_without_gripper_refuses_event_trajectory(
        replay_session, monkeypatch) -> None:
    s, _state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    arm, calls = _install_session_arm(monkeypatch, s)
    with pytest.raises(TrajectoryReplayError) as exc:
        s.execute("trajectory_replay", {
            "samples": _session_samples(),
            "events": [{"sampleIndex": 1, "action": "grasp", "forceN": 20}],
        })
    assert exc.value.stage == "precondition"
    assert exc.value.event_index == 1
    assert calls == {"sync": [], "follow": [], "hold": []}
    assert s.motion_in_flight() is False


def test_session_disable_cancels_replay_during_gripper_wait(
        replay_session, monkeypatch) -> None:
    s, state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    fake = FakeGripper(clock, grasp_outcome="never")
    s.set_gripper(fake)
    _arm, calls = _install_session_arm(monkeypatch, s)
    started = threading.Event()
    release = threading.Event()

    def on_poll(count):
        if count >= 2:
            started.set()
            assert release.wait(5.0)

    fake.on_poll = on_poll
    results: list = []
    errors: list[BaseException] = []

    def run_replay():
        try:
            results.append(s.execute("trajectory_replay", {
                "samples": _session_samples(),
                "events": [{"sampleIndex": 1, "action": "grasp",
                            "forceN": 20}],
            }))
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    thread = threading.Thread(target=run_replay)
    thread.start()
    try:
        assert started.wait(5.0)
        t0 = time.monotonic()
        with s._lock:
            active = s._active_replay
        assert active is not None
        s._cancel_active_replay()
        release.set()
        thread.join(2.0)
        assert not thread.is_alive()
        assert time.monotonic() - t0 < 2.0
        assert errors == []
        assert results and results[0]["interrupted"] is True
        assert results[0]["gripperStopped"] is True
        assert fake.stop_calls == 1
        assert len(calls["hold"]) == 1
    finally:
        release.set()
        thread.join(5.0)
        s.set_gripper(None)


def test_session_trajectory_stop_during_gripper_wait_reports_estopped(
        replay_session, monkeypatch) -> None:
    s, _state = replay_session
    clock = FakeClock()
    s._trajectory_clock = clock
    s._trajectory_sleep = clock.sleep
    fake = FakeGripper(clock, grasp_outcome="never")
    s.set_gripper(fake)
    _arm, _calls = _install_session_arm(monkeypatch, s)
    waiting = threading.Event()
    release = threading.Event()

    def on_poll(count):
        if count >= 2:
            waiting.set()
            assert release.wait(5.0)

    fake.on_poll = on_poll
    replay_results: list = []
    replay_errors: list[BaseException] = []

    def run_replay():
        try:
            replay_results.append(s.execute("trajectory_replay", {
                "samples": _session_samples(),
                "events": [{"sampleIndex": 1, "action": "grasp",
                            "forceN": 20}],
            }))
        except BaseException as exc:  # noqa: BLE001
            replay_errors.append(exc)

    replay_thread = threading.Thread(target=run_replay)
    replay_thread.start()
    try:
        assert waiting.wait(5.0)
        stop_result: list = []

        def run_stop():
            try:
                stop_result.append(s.execute("trajectory_stop", {}))
            except BaseException as exc:  # noqa: BLE001
                stop_result.append(exc)

        stop_thread = threading.Thread(target=run_stop)
        stop_thread.start()
        with s._lock:
            active = s._active_replay
        assert active is not None
        assert _wait(lambda: active.cancel.is_set(), 2.0)
        release.set()
        stop_thread.join(5.0)
        replay_thread.join(5.0)
        assert not stop_thread.is_alive() and not replay_thread.is_alive()
        assert stop_result == [{"stopped": True, "gripperStopped": True}]
        assert replay_errors == []
        assert replay_results and replay_results[0]["interrupted"] is True
        assert replay_results[0]["gripperStopped"] is True
        assert fake.stop_calls == 1
    finally:
        release.set()
        replay_thread.join(5.0)
        s.set_gripper(None)
