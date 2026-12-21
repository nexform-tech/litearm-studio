"""示教轨迹流式回放 (`trajectory_replay` / `trajectory_stop`) 的单测。

纯流式逻辑用注入的假时钟/假 sleep 驱动, 不睡真实时间; Session 集成用例在
`--fake` 会话上跑, 用假 arm 方法记录调用。
"""
from __future__ import annotations

import json
import threading
import time
from types import SimpleNamespace

import litearm
import pytest

from litearm_studio_daemon import obs
from litearm_studio_daemon import trajectory_replay as tr
from litearm_studio_daemon.errors import (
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


def _settle_frames(rate_hz: float = tr.TRAJECTORY_STREAM_RATE_HZ) -> int:
    return max(1, int(round(tr.TRAJECTORY_HOLD_SETTLE_S * rate_hz)))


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
        settle = _settle_frames()
        assert len(arm.follow_calls) == expected_frames + settle
        assert result["frames"] == expected_frames
        assert result["total"] == 2
        assert result["interrupted"] is False
        assert result["lateTicks"] == 0
        stream_calls = arm.follow_calls[:expected_frames]
        settle_calls = arm.follow_calls[expected_frames:]
        first_q, first_dq, kp, kd = stream_calls[0]
        assert first_q == pytest.approx([0.0, 0.0])
        assert first_dq == pytest.approx([0.0, 0.0])
        assert kp == [tr.TRAJECTORY_KP] * 2
        assert kd == [tr.TRAJECTORY_KD] * 2
        last_q, last_dq, _, _ = stream_calls[-1]
        assert last_q == pytest.approx([1.0, 1.0])
        assert last_dq == pytest.approx([2.0 * speed, 2.0 * speed])
        # 逐拍核对插值: traj_t = min(k * 0.01 * speed, 0.1), q = traj_t / 0.1
        for k, (q, dq, _kp, _kd) in enumerate(stream_calls):
            traj_t = min(k * 0.01 * speed, 0.1)
            frac = traj_t / 0.1
            assert q == pytest.approx([frac] * 2)
            assert dq == pytest.approx([2.0 * frac * speed] * 2)
        # 交接驻留: 在末参考点、零速度、同一组软增益。
        assert len(settle_calls) == settle
        for q, dq, kp, kd in settle_calls:
            assert q == pytest.approx([1.0, 1.0])
            assert dq == pytest.approx([0.0, 0.0])
            assert kp == [tr.TRAJECTORY_KP] * 2
            assert kd == [tr.TRAJECTORY_KD] * 2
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


def test_hold_targets_last_streamed_reference_not_measured_q() -> None:
    arm = FakeArm(n=2)
    # 实测滞后于最后参考点 (如 J6 重力下垂/跟踪滞后), 且是缓存里的快照。
    state = SimpleNamespace(q=[0.7, -0.3], enabled=True, faulted=False)
    plan = _plan(_samples_basic(2))
    progress: list[dict] = []
    order: list[str] = []

    def follow(_arm, idx, q, dq):
        order.append("stream" if idx <= 11 else "settle")

    def hold(_arm, q, speed):
        order.append("hold")

    arm.follow_hook = follow
    arm.hold_hook = hold
    result = _stream(arm, plan, get_state=lambda: state,
                     on_progress=progress.append)
    settle = _settle_frames()
    assert result["frames"] == 11
    assert len(arm.follow_calls) == 11 + settle
    # 保持目标 = 最后下发的 joint_follow 参考点, 不是滞后的实测 q (不会反向拽回)。
    assert len(arm.hold_calls) == 1
    q, speed = arm.hold_calls[0]
    assert q == pytest.approx([1.0, 1.0])
    assert q != pytest.approx([0.7, -0.3])
    assert speed == tr.TRAJECTORY_HOLD_SPEED == 0.3
    # 交接前先在末参考点以零速度、同一组软增益驻留, 再发 movej。
    settle_calls = arm.follow_calls[11:]
    assert len(settle_calls) == settle
    for sq, sdq, skp, skd in settle_calls:
        assert sq == pytest.approx([1.0, 1.0])
        assert sdq == pytest.approx([0.0, 0.0])
        assert skp == [tr.TRAJECTORY_KP] * 2
        assert skd == [tr.TRAJECTORY_KD] * 2
    assert order == ["stream"] * 11 + ["settle"] * settle + ["hold"]
    expected_travel = max(abs(0.7 - 1.0), abs(-0.3 - 1.0))
    expected_budget = max(
        2.0,
        expected_travel / (tr.TRAJECTORY_HOLD_SPEED * 1.75) + 1.5)
    assert arm.hold_timeout_seen == [pytest.approx(expected_budget)]
    assert arm.move_timeout == 15.0
    hold_progress = [p for p in progress if p["phase"] == "hold"]
    assert len(hold_progress) == 1
    assert hold_progress[0]["current"] == 2
    assert hold_progress[0]["elapsedMs"] == 100


def test_hold_timeout_tolerated_when_stationary_close() -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.98, 0.97], enabled=True, faulted=False)
    plan = _plan(_samples_basic(2))

    def hold(_arm, q, speed):
        state.q = [0.94, 0.97]      # 相对保持目标残差 0.06 <= 0.10
        raise litearm.MotionTimeoutError("未到位")

    arm.hold_hook = hold
    result = _stream(arm, plan, get_state=lambda: state)
    assert result["frames"] == 11
    assert arm.move_timeout == 15.0


@pytest.mark.parametrize("case", ["far", "faulted"])
def test_hold_timeout_far_or_faulted_raises_hold_error(case: str) -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.98, 0.97], enabled=True, faulted=False)
    plan = _plan(_samples_basic(2))

    def hold(_arm, q, speed):
        if case == "far":
            state.q = [0.5, 0.97]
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
    assert len(arm.follow_calls) == 5, "停止后不再追加驻留帧"
    assert len(arm.hold_calls) == 1, "停止后必须发保持以接管伺服环"
    q, speed = arm.hold_calls[0]
    # 第 5 拍 (tick 4) 的最后参考点: traj_t=0.04s, q=0.04。
    assert q == pytest.approx([0.04, 0.04])
    assert speed == tr.TRAJECTORY_HOLD_SPEED
    assert progress[-1]["phase"] == "hold"


def test_hold_settle_error_reports_hold_stage_and_skips_movej() -> None:
    arm = FakeArm(n=2)
    plan = _plan(_samples_basic(2))
    stream_frames = tr.tick_count(plan.duration, plan.speed)

    def follow(_arm, idx, q, dq):
        if idx == stream_frames + 1:
            raise litearm.CommandRejectedError("拒绝", cmd=0x1D, code=3)

    arm.follow_hook = follow
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan)
    err = exc.value
    assert err.stage == "hold"
    assert err.sample_index == 2 and err.sample_total == 2
    assert err.elapsed_ms == 100
    assert isinstance(err.cause, litearm.CommandRejectedError)
    assert arm.hold_calls == []


def test_hold_settle_fault_aborts_before_movej() -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[0.99, 0.99], enabled=True, faulted=False,
                            fault_detail="FAULT,POS_VIOL 断轴=J6")
    plan = _plan(_samples_basic(2))
    stream_frames = tr.tick_count(plan.duration, plan.speed)

    def follow(_arm, idx, q, dq):
        if idx == stream_frames + 1:
            state.faulted = True

    arm.follow_hook = follow
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, get_state=lambda: state)
    err = exc.value
    assert err.stage == "hold"
    assert isinstance(err.cause, litearm.MotorFaultError)
    assert "POS_VIOL" in str(err)
    assert arm.hold_calls == []
    assert len(arm.follow_calls) == stream_frames + 1


def test_stop_during_settle_exits_promptly_and_holds() -> None:
    arm = FakeArm(n=2)
    stop = threading.Event()
    plan = _plan(_samples_basic(2))
    clock = FakeClock()
    stream_frames = tr.tick_count(plan.duration, plan.speed)
    stop_at: list[float] = []

    def follow(_arm, idx, q, dq):
        if idx == stream_frames + 1:
            stop_at.append(clock.now)
            stop.set()

    arm.follow_hook = follow
    result = _stream(arm, plan, clock=clock, stop_event=stop)
    assert result["frames"] == stream_frames
    assert result["interrupted"] is False
    assert len(arm.follow_calls) == stream_frames + 1, \
        "停止后不应继续发驻留帧"
    assert clock.now == pytest.approx(stop_at[0]), \
        "停止后不应再等满驻留节拍"
    assert len(arm.hold_calls) == 1
    q, speed = arm.hold_calls[0]
    assert q == pytest.approx([1.0, 1.0])
    assert speed == tr.TRAJECTORY_HOLD_SPEED


def test_hold_settle_transport_error_propagates_raw() -> None:
    arm = FakeArm(n=2)
    plan = _plan(_samples_basic(2))
    stream_frames = tr.tick_count(plan.duration, plan.speed)

    def follow(_arm, idx, q, dq):
        if idx == stream_frames + 1:
            raise litearm.TransportError("链路断了")

    arm.follow_hook = follow
    with pytest.raises(litearm.TransportError, match="链路断了"):
        _stream(arm, plan)
    assert arm.hold_calls == []


def test_fault_after_last_stream_frame_raises_hold_error() -> None:
    arm = FakeArm(n=2)
    state = SimpleNamespace(q=[1.0, 1.0], enabled=True, faulted=False,
                            fault_detail="FAULT,POS_VIOL 断轴=J6")
    plan = _plan(_samples_basic(2))
    stream_frames = tr.tick_count(plan.duration, plan.speed)

    def follow(_arm, idx, q, dq):
        if idx == stream_frames:
            state.faulted = True

    arm.follow_hook = follow
    with pytest.raises(TrajectoryReplayError) as exc:
        _stream(arm, plan, get_state=lambda: state)
    err = exc.value
    assert err.stage == "hold"
    assert isinstance(err.cause, litearm.MotorFaultError)
    assert "POS_VIOL" in str(err)
    assert arm.hold_calls == []
    assert len(arm.follow_calls) == stream_frames


def test_hold_emits_handoff_event_with_target_and_measured(tmp_path) -> None:
    from litearm_studio_daemon import obs
    from litearm_studio_daemon.obs import handlers

    obs.configure(log_dir=tmp_path, version="test", level="INFO")
    try:
        arm = FakeArm(n=2)
        state = SimpleNamespace(q=[0.9, 0.8], enabled=True, faulted=False)
        plan = _plan(_samples_basic(2))
        _stream(arm, plan, get_state=lambda: state)
        obs.flush()
        rows = [json.loads(line) for line in
                (tmp_path / handlers.LOG_FILE_NAME)
                .read_text(encoding="utf-8").splitlines() if line.strip()]
        handoffs = [row for row in rows
                    if row["event"] == obs.TRAJECTORY_HANDOFF]
        assert len(handoffs) == 1
        record = handoffs[0]
        assert record["severity"] == "INFO"
        assert record["kind"] == "command"
        fields = record["fields"]
        assert fields["hold_target"] == pytest.approx([1.0, 1.0])
        assert fields["measured_q"] == pytest.approx([0.9, 0.8])
        assert fields["residual_rad"] == pytest.approx(0.2)
        assert fields["initial_residual_rad"] == pytest.approx(0.2)
        assert fields["settle_frames"] == _settle_frames()
        assert fields["settle_ms"] == pytest.approx(
            tr.TRAJECTORY_HOLD_SETTLE_S * 1000.0)
        assert fields["hold_speed"] == 0.3
        assert fields["speed"] == 1.0
        assert fields["sample_total"] == 2
    finally:
        obs.shutdown()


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
    assert "trajectory_replay" in obs.NOTABLE_COMMANDS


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
    # 保持目标 = 最后流式参考点 [0.2]*7, 不是缓存里的实测 q ([0.0]*7)。
    assert calls["hold"][0][0] == [0.2] * 7
    assert calls["hold"][0][1] == 0.3
    assert calls["hold"][0][2] == pytest.approx(2.0)
    settle = _settle_frames()
    assert len(calls["follow"]) == 3 + settle
    for idx, expected in enumerate((0.0, 0.1, 0.2)):
        q, dq, kp, kd = calls["follow"][idx]
        assert q == pytest.approx([expected] * 7)
        assert dq == pytest.approx([1.0] * 7)
        assert kp == [30.0] * 7 and kd == [1.0] * 7
    for q, dq, kp, kd in calls["follow"][3:]:
        assert q == pytest.approx([0.2] * 7)
        assert dq == pytest.approx([0.0] * 7)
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
