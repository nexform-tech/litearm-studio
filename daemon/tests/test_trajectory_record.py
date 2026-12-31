"""示教轨迹录制 (`trajectory_record` / `trajectory_record_stop`) 的单测。

录制引擎是 `litearm_tool_trajectory.record()`; 这里测 daemon 适配层 (进度帧、
采样上限、错误归类) 与 Session 集成 (准入、零重力前置条件、互斥、停止与收尾)。
"""
from __future__ import annotations

import threading
import time
from types import SimpleNamespace

import litearm
import pytest

from litearm_studio_daemon import trajectory_replay as tr
from litearm_studio_daemon.errors import (
    MotionBusyError,
    TrajectoryRecordError,
)
from litearm_studio_daemon import budgets
from litearm_studio_daemon.server import command_timeout_s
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
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, dt: float) -> None:
        self.now += max(0.0, float(dt))


class _Msg:
    def __init__(self, value, timestamp: float):
        self.value = value
        self.timestamp = timestamp


class _State:
    def __init__(self, q, dq):
        self.q = list(q)
        self.dq = list(dq)
        self.enabled = True
        self.faulted = False
        self.fault_detail = ""


class FakeRecordArm:
    """按调用次数推进时间戳的假臂; 第一次 refresh 是工具的初始探测。"""

    def __init__(self, n: int = 2, *, fail_after: int | None = None,
                 error: BaseException | None = None,
                 timestamp_step: float = 0.01):
        self.n = n
        self.fail_after = fail_after
        self.error = error
        self.timestamp_step = timestamp_step
        self.calls = 0
        self.t = 0.0

    def get_state(self, refresh: bool = False, timeout: float = 0.5):
        self.calls += 1
        if self.fail_after is not None and self.calls > self.fail_after:
            raise self.error or RuntimeError("stream failed")
        self.t += self.timestamp_step
        state = _State([0.01 * self.calls] * self.n, [0.0] * self.n)
        return _Msg(state, self.t)


# ------------------------------------------------------------------ 适配层

def test_record_trajectory_emits_progress_and_stops_on_event() -> None:
    arm = FakeRecordArm(n=2)
    stop = threading.Event()
    frames: list[dict] = []

    def on_progress(frame: dict) -> None:
        frames.append(frame)
        if frame["count"] >= 3:
            stop.set()

    clock = FakeClock()
    result = tr.record_trajectory(
        arm, stop_event=stop, on_progress=on_progress,
        clock=clock, sleep=clock.sleep)

    assert result["count"] == 3
    assert len(result["samples"]) == 3
    assert [s["t"] for s in result["samples"]] == pytest.approx([0.0, 0.01, 0.02])
    assert [s["q"][0] for s in result["samples"]] == pytest.approx([0.02, 0.03, 0.04])
    assert result["durationMs"] == 20
    assert [f["count"] for f in frames] == [1, 2, 3]
    assert all(f["t"] == "trajectory_record_progress" for f in frames)
    assert frames[-1]["elapsedMs"] == 20


def test_record_trajectory_stops_at_max_samples() -> None:
    arm = FakeRecordArm(n=2)
    clock = FakeClock()
    result = tr.record_trajectory(
        arm, max_samples=2, clock=clock, sleep=clock.sleep)

    assert result["count"] == 2
    assert len(result["samples"]) == 2


def test_record_trajectory_stopped_before_any_sample_returns_empty() -> None:
    arm = FakeRecordArm(n=2)
    stop = threading.Event()
    stop.set()

    clock = FakeClock()
    result = tr.record_trajectory(
        arm, stop_event=stop, clock=clock, sleep=clock.sleep)

    assert result == {"samples": [], "count": 0, "durationMs": 0}
    assert arm.calls <= 1  # 只做了工具的初始探测, 没有采样


def test_record_trajectory_re_raises_transport_error_unwrapped() -> None:
    arm = FakeRecordArm(n=2, fail_after=2,
                        error=litearm.TransportError("链路断了"))
    clock = FakeClock()
    with pytest.raises(litearm.TransportError):
        tr.record_trajectory(arm, clock=clock, sleep=clock.sleep)


def test_record_trajectory_wraps_other_failures() -> None:
    arm = FakeRecordArm(n=2, fail_after=2, error=RuntimeError("boom"))
    clock = FakeClock()
    with pytest.raises(TrajectoryRecordError) as exc:
        tr.record_trajectory(
            arm, clock=clock, sleep=clock.sleep)
    assert "boom" in str(exc.value)


# ------------------------------------------------------------------ Session 集成

@pytest.fixture
def record_session():
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05,
                reconnect=False)
    assert s.connect() is True
    assert _wait(lambda: s.connected)
    assert _wait(lambda: s._poll_thread is not None)
    s._stop_polling()
    state = SimpleNamespace(q=[0.0] * 7, dq=[0.0] * 7, enabled=True,
                            faulted=False, fault_detail="", cart_busy=False)
    with s._lock:
        s._state = state
    try:
        yield s, state
    finally:
        with s._lock:
            active = s._active_record
        if active is not None:
            active.cancel.set()
        s._record_clock = None
        s._record_sleep = None
        s._trajectory_stop_wait_s = None
        s.close()


def test_command_registrations() -> None:
    assert "trajectory_record" in COMMANDS
    assert "trajectory_record_stop" in COMMANDS
    assert "录制" in COMMANDS["trajectory_record"]
    assert "trajectory_record_stop" in TAKEOVER_COMMANDS
    assert "trajectory_record" not in MOTION_COMMANDS
    assert "trajectory_record_stop" not in MOTION_COMMANDS
    assert command_timeout_s("trajectory_record") == budgets.TRAJECTORY_RECORD_TIMEOUT_S


def test_session_record_streams_progress_and_stops(record_session) -> None:
    s, _state = record_session
    events: list[dict] = []
    s.add_listener(events.append)
    with s._lock:
        s._zero_g_since = time.monotonic()

    result: list = []
    errors: list[BaseException] = []

    def run_record() -> None:
        try:
            result.append(s.execute("trajectory_record", {}))
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    thread = threading.Thread(target=run_record)
    thread.start()
    try:
        assert _wait(lambda: s._active_record is not None, 2.0)
        assert _wait(
            lambda: any(e.get("t") == "trajectory_record_progress"
                        and e.get("count", 0) >= 2 for e in events), 5.0)
        stop_result = s.execute("trajectory_record_stop", {})
        assert stop_result == {"stopped": True}
        thread.join(5.0)
        assert not thread.is_alive()
        assert errors == []
        assert len(result) == 1
        assert result[0]["count"] >= 2
        assert len(result[0]["samples"]) == result[0]["count"]
        first = result[0]["samples"][0]
        assert set(first) == {"t", "q", "dq"}
        assert len(first["q"]) == 7 and len(first["dq"]) == 7
        assert result[0]["samples"][0]["t"] == 0.0
        assert any(e.get("t") == "trajectory_record_progress" for e in events)
        assert s._active_record is None
    finally:
        thread.join(5.0)


def test_session_record_requires_zero_gravity(record_session) -> None:
    s, _state = record_session
    with pytest.raises(TrajectoryRecordError) as exc:
        s.execute("trajectory_record", {})
    assert "零重力" in str(exc.value)
    assert s._active_record is None


@pytest.mark.parametrize("make_state,needle", [
    (lambda: SimpleNamespace(q=[0.0] * 7, enabled=False, faulted=False,
                             fault_detail=""), "未使能"),
    (lambda: SimpleNamespace(q=[0.0] * 7, enabled=True, faulted=True,
                             fault_detail="FAULT"), "故障"),
])
def test_session_record_preconditions_reject_bad_state(
        record_session, make_state, needle) -> None:
    s, _state = record_session
    with s._lock:
        s._state = make_state()
        s._zero_g_since = time.monotonic()
    with pytest.raises(TrajectoryRecordError) as exc:
        s.execute("trajectory_record", {})
    assert needle in str(exc.value)
    assert s._active_record is None


def test_session_rejects_motion_and_second_record_while_recording(
        record_session) -> None:
    s, _state = record_session
    with s._lock:
        s._zero_g_since = time.monotonic()
    errors: list[BaseException] = []

    def run_record() -> None:
        try:
            s.execute("trajectory_record", {})
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    thread = threading.Thread(target=run_record)
    thread.start()
    try:
        assert _wait(lambda: s._active_record is not None, 2.0)
        for method, params in (
            ("movej", {"q": [0.1] * 7}),
            ("movej", {"q": [0.1] * 7, "supersede": True}),
            ("movej_sync", {"q": [0.1] * 7, "supersede": True}),
            ("movel", {"pose": [0.3, 0.0, 0.4, 0.0, 0.0, 0.0]}),
            ("trajectory_replay", {"samples": [
                {"t": 0.0, "q": [0.0] * 7, "dq": [0.0] * 7},
                {"t": 0.1, "q": [0.1] * 7, "dq": [0.0] * 7}]}),
            ("stop_jog", {}),
            ("trajectory_record", {}),
            ("zero_g_start", {}),
        ):
            with pytest.raises(MotionBusyError):
                s.execute(method, params)
        assert s.execute("trajectory_record_stop", {}) == {"stopped": True}
        thread.join(5.0)
        assert not thread.is_alive()
        assert errors == []
    finally:
        thread.join(5.0)


def test_trajectory_record_stop_without_active_record_returns_false(
        record_session) -> None:
    s, _state = record_session
    assert s.execute("trajectory_record_stop", {}) == {"stopped": False}


def test_zero_g_stop_cancels_active_record(record_session) -> None:
    s, _state = record_session
    with s._lock:
        s._zero_g_since = time.monotonic()
    results: list = []
    errors: list[BaseException] = []

    def run_record() -> None:
        try:
            results.append(s.execute("trajectory_record", {}))
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    thread = threading.Thread(target=run_record)
    thread.start()
    try:
        assert _wait(lambda: s._active_record is not None, 2.0)
        assert _wait(
            lambda: s._active_record is not None
            and s._active_record.sample_count >= 1, 5.0)
        s.execute("zero_g_stop", {})
        thread.join(5.0)
        assert not thread.is_alive(), "退出零重力后录制应立即收尾"
        assert errors == []
        assert results and results[0]["count"] >= 1
    finally:
        thread.join(5.0)


def test_disconnect_cancels_active_record(record_session) -> None:
    s, _state = record_session
    with s._lock:
        s._zero_g_since = time.monotonic()
    results: list = []
    errors: list[BaseException] = []

    def run_record() -> None:
        try:
            results.append(s.execute("trajectory_record", {}))
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    thread = threading.Thread(target=run_record)
    thread.start()
    try:
        assert _wait(lambda: s._active_record is not None, 2.0)
        t0 = time.monotonic()
        s.disconnect()
        thread.join(2.0)
        assert not thread.is_alive(), "disconnect 后录制没有及时收尾"
        assert time.monotonic() - t0 < 2.0
        assert s._active_record is None
        assert errors == []
    finally:
        thread.join(5.0)


def test_trajectory_record_stop_timeout_raises_serializable_error(
        record_session, monkeypatch) -> None:
    s, _state = record_session
    with s._lock:
        s._zero_g_since = time.monotonic()
    # 让录制线程卡在 state 读取上, 验证 stop 超时的错误类型。
    release = threading.Event()
    entered = threading.Event()
    arm = s._arm

    def slow_get_state(refresh: bool = False, timeout: float = 0.5):
        if refresh and entered.is_set():
            assert release.wait(5.0)
        if refresh:
            entered.set()
        return _Msg(SimpleNamespace(q=[0.0] * 7, dq=[0.0] * 7,
                                    enabled=True, faulted=False,
                                    fault_detail=""),
                    time.monotonic())

    monkeypatch.setattr(arm, "get_state", slow_get_state)
    errors: list[BaseException] = []

    def run_record() -> None:
        try:
            s.execute("trajectory_record", {})
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    thread = threading.Thread(target=run_record)
    thread.start()
    try:
        assert _wait(lambda: s._active_record is not None, 2.0)
        assert entered.wait(2.0)
        s._trajectory_stop_wait_s = 0.05
        with pytest.raises(TrajectoryRecordError) as exc:
            s.execute("trajectory_record_stop", {})
        assert "超时" in str(exc.value)
    finally:
        release.set()
        thread.join(5.0)
