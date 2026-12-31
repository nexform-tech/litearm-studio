"""关节连续点动 (`joint_jog_start` / `joint_jog_stop`) 的单测。"""
from __future__ import annotations

import threading
import time
from types import SimpleNamespace

import pytest

from litearm_studio_daemon import joint_jog as jj
from litearm_studio_daemon.errors import JointJogError, MotionBusyError
from litearm_studio_daemon.session import Session


def _wait(pred, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(0.005)
    return False


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, dt: float) -> None:
        self.now += max(0.0, float(dt))


class FakeArm:
    def __init__(self, n: int = 2) -> None:
        self.n = n
        self.follow_calls: list = []
        self.on_frame = None

    def joint_follow(self, q, dq, kp, kd):
        self.follow_calls.append((list(q), list(dq), list(kp), list(kd)))
        if self.on_frame is not None:
            self.on_frame(len(self.follow_calls), q, dq)


def _stream(arm, q0, **kwargs):
    clock = FakeClock()
    kwargs.setdefault("joint", 0)
    kwargs.setdefault("sign", 1)
    kwargs.setdefault("speed", 0.1)
    kwargs.setdefault("get_state", lambda: None)
    kwargs.setdefault("clock", clock)
    kwargs.setdefault("sleep", clock.sleep)
    return jj.stream_joint_jog(arm, q0, **kwargs)


def test_stream_ramps_target_along_one_joint_and_stops_on_release() -> None:
    arm = FakeArm()
    stop = threading.Event()
    arm.on_frame = lambda n, q, dq: stop.set() if n == 40 else None
    res = _stream(arm, [0.0, 0.0], joint=0, sign=1, speed=0.1,
                  stop_event=stop)
    assert res["frames"] == 40
    assert res["limited"] is False
    qs = [c[0] for c in arm.follow_calls]
    dqs = [c[1] for c in arm.follow_calls]
    assert all(q[1] == 0.0 and q[0] >= 0.0 for q in qs)
    assert qs[-1][0] > qs[0][0] == 0.0
    assert all(abs(d[0]) <= 0.1 * jj.MOVEJ_SPEED_LIMIT_RAD_S + 1e-9 for d in dqs)
    assert dqs[0][0] == 0.0 and dqs[-1][0] > 0.0
    assert all(d[1] == 0.0 for d in dqs)


def test_stream_ends_at_soft_limit_with_zero_velocity() -> None:
    arm = FakeArm()
    res = _stream(arm, [0.0], joint=0, sign=1, speed=0.1,
                  q_min=-1.0, q_max=0.05)
    assert res["limited"] is True
    assert res["frames"] > 1
    q, dq = arm.follow_calls[-1][0], arm.follow_calls[-1][1]
    assert q[0] == pytest.approx(0.05)
    assert dq[0] == 0.0


def test_stream_at_limit_sends_nothing() -> None:
    arm = FakeArm()
    res = _stream(arm, [0.05], joint=0, sign=1, speed=0.1,
                  q_min=-1.0, q_max=0.05)
    assert res == {"frames": 0, "elapsedMs": 0, "limited": True, "q": [0.05]}
    assert arm.follow_calls == []


def test_stream_raises_on_fault() -> None:
    arm = FakeArm()
    states = iter([None] * 12 + [SimpleNamespace(faulted=True,
                                                 fault_detail="overcurrent")])
    arm.on_frame = lambda n, q, dq: None

    def get_state():
        return next(states, SimpleNamespace(faulted=True, fault_detail=""))

    with pytest.raises(JointJogError, match="故障"):
        _stream(arm, [0.0], joint=0, sign=1, speed=0.1, get_state=get_state)


def test_validate_params_rejects_bad_input() -> None:
    good = {"joint": 0, "sign": 1, "speed": 0.1}
    assert jj.validate_params(good, n_joints=7) == (0, 1, 0.1)
    for bad in (
        {}, {"joint": 7, "sign": 1}, {"joint": 0, "sign": 0},
        {"joint": 0, "sign": True}, {"joint": 0, "sign": 1, "speed": 0.5},
        {"joint": 0, "sign": 1, "speed": float("nan")},
        {"joint": 0, "sign": 1, "speed": True},
    ):
        with pytest.raises(ValueError):
            jj.validate_params(bad, n_joints=7)


def test_wrap_stream_error_maps_joint_follow_rejection() -> None:
    class Rejected(Exception):
        cmd = 0x08
        code = 0x04

    err = jj.wrap_stream_error(Rejected("raw"))
    assert isinstance(err, JointJogError)
    assert "零重力" in str(err)
    assert isinstance(err.cause, Rejected)


@pytest.fixture
def jog_session():
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05,
                reconnect=False)
    assert s.connect() is True
    assert _wait(lambda: s.connected)
    assert _wait(lambda: s._poll_thread is not None)
    s._stop_polling()
    with s._lock:
        s._state = SimpleNamespace(q=[0.0] * 7, enabled=True, faulted=False,
                                   fault_detail="", cart_busy=False)
    try:
        yield s
    finally:
        with s._lock:
            jog = s._active_jog
        if jog is not None:
            jog.abort.set()
            jog.cancel.set()
        s._stop_follow_hold()
        s.close()


def test_session_jog_streams_follows_holds_and_rejects_other_motion(
        jog_session: Session) -> None:
    s = jog_session
    arm = s._arm
    calls: list = []
    lock = threading.Lock()

    def follow(q, dq, kp, kd):
        with lock:
            calls.append((list(q), list(dq)))

    arm.joint_follow = follow
    result: dict = {}

    def run():
        result["value"] = s.execute("joint_jog_start",
                                    {"joint": 0, "sign": 1, "speed": 0.1})

    th = threading.Thread(target=run)
    th.start()
    assert _wait(lambda: len(calls) >= 5)
    assert s.motion_in_flight() is True
    with pytest.raises(MotionBusyError):
        s.execute("movej", {"q": [0.1] * 7, "speed": 0.5, "supersede": True})

    assert s.execute("joint_jog_stop", {}) == {"stopped": True}
    th.join(5.0)
    assert not th.is_alive()
    out = result["value"]
    assert out["frames"] >= 5
    assert out["limited"] is False
    assert s.motion_in_flight() is False

    hold = s._follow_hold
    assert hold is not None and hold.alive
    assert _wait(lambda: any(all(v == 0.0 for v in dq) and q[0] > 0.0
                             for q, dq in calls))
    assert s.execute("joint_jog_stop", {}) == {"stopped": False}


def test_session_jog_waits_for_in_flight_movej_before_streaming(
        jog_session: Session) -> None:
    s = jog_session
    arm = s._arm
    entered = threading.Event()
    release = threading.Event()
    calls: list = []

    def movej(q, speed=1.0):
        entered.set()
        release.wait(5.0)

    arm.movej = movej
    arm.joint_follow = lambda q, dq, kp, kd: calls.append((list(q), list(dq)))
    mv_done: list = []
    mt = threading.Thread(
        target=lambda: mv_done.append(s.execute(
            "movej", {"q": [0.0] * 7, "speed": 0.5, "supersede": True})))
    mt.start()
    assert entered.wait(2.0)
    jog_done: dict = {}
    jt = threading.Thread(
        target=lambda: jog_done.setdefault(
            "v", s.execute("joint_jog_start",
                           {"joint": 0, "sign": 1, "speed": 0.1})))
    jt.start()
    time.sleep(0.05)
    assert calls == []
    release.set()
    mt.join(5.0)
    assert not mt.is_alive() and len(mv_done) == 1
    assert _wait(lambda: len(calls) >= 3)
    assert s.execute("joint_jog_stop", {}) == {"stopped": True}
    jt.join(5.0)
    assert not jt.is_alive() and jog_done["v"]["frames"] >= 3


def test_session_jog_refuses_disabled_arm_and_leaves_hold_alone(
        jog_session: Session) -> None:
    s = jog_session
    with s._lock:
        s._state = SimpleNamespace(q=[0.0] * 7, enabled=False, faulted=False,
                                   fault_detail="", cart_busy=False)
    s._arm.joint_follow = lambda *a: None
    with pytest.raises(JointJogError, match="使能"):
        s.execute("joint_jog_start", {"joint": 0, "sign": 1, "speed": 0.1})
    assert s._follow_hold is None
