"""ZeroingManager / Session integration tests (fake library session)."""
from __future__ import annotations

import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from litearm_auto_zero import (
    AxisResult,
    FirmwareLink,
    FirmwareTooOldError,
    ZeroingCancelled,
    ZeroingEvent,
)
from litearm_studio_daemon import zeroing_limits
from litearm_studio_daemon.errors import MotionBusyError, ZeroingError
from litearm_studio_daemon.server import _is_energy_down_frame, create_app
from litearm_studio_daemon.zeroing import ZeroingManager, _restore_limits_for_hold
from litearm_studio_daemon.session import Session


def wait_until(pred, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(0.01)
    return bool(pred())


class StubSession:
    def __init__(self, *, precheck=None):
        self.frames: list[dict] = []
        self.connected = True
        self.precheck = precheck
        self.arm = object()

    def _broadcast(self, event: dict) -> None:
        self.frames.append(event)

    def zeroing_precheck(self):
        return self.precheck

    def zeroing_arm(self):
        return self.arm if self.connected else None


class FakeLink:
    """Stand-in for FirmwareLink's RAM soft-limit widening."""

    def __init__(self):
        self._widened = set(range(1, 8))
        self.restore_calls = 0
        self.widen_calls = 0
        self.fail_restore: list[int] = []

    def restore_limits(self):
        self.restore_calls += 1
        if self.fail_restore:
            return list(self.fail_restore)
        self._widened.clear()
        return []

    def pending_restore(self):
        return list(self.fail_restore)

    def _widen_limits(self):
        self.widen_calls += 1
        self._widened.update(range(1, 8))


class FakeBus:
    """Minimal ArmBus stand-in for the zero_home loop."""

    def __init__(self, q: float = 0.01):
        self.ids = list(range(1, 8))
        self.q = {i: q for i in self.ids}
        self.err = {i: 0x1 for i in self.ids}
        self.hold_targets = dict(self.q)
        self.controlling = True
        self.sent: list[tuple[int, float]] = []
        self.stopped = False

    def stop(self):
        self.stopped = True

    def poll(self, timeout=0.0):
        pass

    def check_fresh(self, *args, **kwargs):
        pass

    def check_stop(self):
        pass

    def ensure_enabled(self, timeout=4.0):
        return True

    def send_mit(self, esc, q, dq, kp, kd, tau):
        self.sent.append((esc, q))


class FakeLibSession:
    """Stand-in for litearm_auto_zero.ZeroingSession."""

    def __init__(self, arm, *, options=None, stop_event=None, on_event=None,
                 log=None):
        self.arm = arm
        self.options = options
        self.stop_event = stop_event or threading.Event()
        self.on_event = on_event
        self.controlling = True
        self.closed = False
        self.controlling_at_close = None
        self.jog: list[int] = []
        self.jog_speed = None
        self.bus = FakeBus()
        self.link = FakeLink()
        self.ticks = 0
        self.write_calls = 0
        self.open_error = None
        self.axis_error = None
        self.auto_wait_stop = False
        self.manual_written = threading.Event()
        self.snapshot_q = None

    def _emit(self, kind, **kw):
        if self.on_event is not None:
            self.on_event(ZeroingEvent(kind=kind, **kw))

    def open(self, *, disable_if_enabled=False):
        if self.open_error is not None:
            raise self.open_error
        self._emit("phase", phase="opened")

    def auto_zero(self, axes, options=None):
        results = []
        for i, axis in enumerate(axes, 1):
            self._emit("axis_start", axis=axis, index=i, total=len(axes))
            self._emit("phase", phase="seek", axis=axis, side=1)
            if self.axis_error is not None and axis == self.axis_error[0]:
                self._emit("axis_done", axis=axis, code="error",
                           detail=str(self.axis_error[1]))
                results.append(AxisResult(axis, "failed", code="error",
                                          detail=str(self.axis_error[1])))
                break
            self._emit("stop_found", axis=axis, side=1, q=1.25)
            self._emit("axis_done", axis=axis, code="ok", q=0.0)
            results.append(AxisResult(axis, "written", q_after=0.0,
                                      code="ok"))
        if self.auto_wait_stop:
            while not self.stop_event.is_set():
                self.stop_event.wait(0.02)
            raise ZeroingCancelled()
        return results

    def manual_begin(self, axis):
        self._emit("manual_released", axis=axis)

    def manual_set_jog(self, direction, *, speed=None):
        self.jog.append(direction)
        if speed is not None:
            self.jog_speed = speed

    def manual_tick(self):
        self.ticks += 1
        if self.stop_event.is_set():
            raise ZeroingCancelled()

    def manual_write(self):
        self.write_calls += 1
        self._emit("manual_written", axis=4, code="ok", q=0.001)
        return AxisResult(4, "written", q_after=0.001, code="ok")

    def snapshot(self):
        return {"controlling": self.controlling, "enabled": self.controlling,
                "q": self.snapshot_q}

    def close(self):
        self.controlling_at_close = self.bus.controlling
        self.closed = True
        self.controlling = False


def make_manager(precheck=None, configure=None):
    session = StubSession(precheck=precheck)
    lib_sessions: list[FakeLibSession] = []

    def factory(arm, **kw):
        s = FakeLibSession(arm, **kw)
        if configure is not None:
            configure(s)
        lib_sessions.append(s)
        return s

    manager = ZeroingManager(session, session_factory=factory, stop_wait_s=2.0)
    manager.lib_sessions = lib_sessions  # type: ignore[attr-defined]
    return session, manager


def test_precheck_error_blocks_start():
    session, manager = make_manager(precheck=("sim", "fake transport"))
    with pytest.raises(ZeroingError) as info:
        manager.start_auto()
    assert info.value.reason == "sim"
    assert manager.status()["phase"] == "idle"
    assert manager.status()["active"] is False


def test_auto_zero_emits_state_and_holds_until_stop():
    session, manager = make_manager()
    out = manager.start_auto([7, 6])
    assert out["active"] is True
    assert wait_until(lambda: manager.status()["ok"] is True
                      and manager.status()["phase"] == "holding")
    st = manager.status()
    assert st["holding"] is True
    assert st["active"] is True
    assert [r["axis"] for r in st["results"]] == [7, 6]
    assert all(r["status"] == "written" for r in st["results"])
    frames = [f for f in session.frames if f.get("t") == "zero_state"]
    assert frames and frames[-1]["rev"] >= frames[0]["rev"]
    assert any(f.get("phase") == "seeking" for f in frames)

    out = manager.stop()
    assert out["active"] is False
    assert out["holding"] is False
    assert out["ok"] is True
    assert out["phase"] == "done"
    assert manager.lib_sessions[-1].closed is True


def test_auto_zero_speed_is_passed_to_the_library_and_validated():
    session, manager = make_manager()
    manager.start_auto([7], v_seek=0.5)
    assert wait_until(lambda: manager.status()["phase"] == "holding")
    assert manager.lib_sessions[-1].options.v_seek == 0.5
    manager.stop()
    manager.reset()

    with pytest.raises(ZeroingError) as info:
        manager.start_auto([7], v_seek=9.0)
    assert info.value.reason == "invalid_speed"
    assert manager.lib_sessions[-1].options.v_seek == 0.5
    assert manager.status()["active"] is False


def test_manual_zero_speed_is_passed_to_the_library_and_validated():
    session, manager = make_manager()
    manager.start_manual(4, v_seek=0.8)
    assert manager.lib_sessions[-1].options.v_seek == 0.8
    manager.stop()
    manager.reset()

    with pytest.raises(ZeroingError) as info:
        manager.start_manual(4, v_seek=0)
    assert info.value.reason == "invalid_speed"
    assert manager.status()["active"] is False


def test_auto_zero_then_manual_and_auto_reuse_the_holding_session():
    session, manager = make_manager()
    manager.start_auto([7])
    assert wait_until(lambda: manager.status()["phase"] == "holding")
    assert len(manager.lib_sessions) == 1
    assert manager.lib_sessions[-1].closed is False

    # 自动标零完成后整臂仍在保持：直接开始手动标零，不关闭/重开会话。
    out = manager.start_manual(4)
    assert out["phase"] == "manual"
    assert out["manualAxis"] == 4
    assert len(manager.lib_sessions) == 1
    manager.jog(1)
    assert manager.lib_sessions[-1].jog == [1]
    out = manager.manual_write()
    assert out["ok"] is True
    assert out["holding"] is True
    assert manager.lib_sessions[-1].closed is False

    # 手动标零完成后同样可以再次自动标零。
    manager.start_auto([6])
    assert wait_until(lambda: manager.status()["phase"] == "holding"
                      and manager.status()["results"][0]["axis"] == 6)
    assert len(manager.lib_sessions) == 1
    assert manager.lib_sessions[-1].closed is False

    out = manager.stop()
    assert out["holding"] is False
    assert manager.lib_sessions[-1].closed is True


def test_zero_home_moves_all_joints_to_zero_and_holds():
    session, manager = make_manager()
    manager.home(v_seek=3.0)
    assert wait_until(lambda: manager.status()["phase"] == "holding")
    assert manager.status()["holding"] is True
    bus = manager.lib_sessions[-1].bus
    assert all(v == 0.0 for v in bus.hold_targets.values())
    assert any(q < 0.01 for _, q in bus.sent)
    manager.stop()
    assert manager.lib_sessions[-1].closed is True


def test_auto_zero_empty_axes_is_rejected_before_job():
    session, manager = make_manager()
    with pytest.raises(ZeroingError) as info:
        manager.start_auto([])
    assert info.value.reason == "invalid_axes"
    assert manager.lib_sessions == []
    assert manager.status()["active"] is False


def test_auto_zero_cancelled_by_stop():
    session, manager = make_manager(
        configure=lambda s: setattr(s, "auto_wait_stop", True))
    manager.start_auto([7])
    assert wait_until(lambda: manager.status()["phase"] == "seeking")
    # Trigger cancellation while the fake is in auto_zero.
    out = manager.stop()
    assert out["active"] is False
    assert out["holding"] is False
    assert out["cancelled"] is True
    assert out["phase"] == "idle"
    assert manager.lib_sessions[-1].closed is True


def test_manual_jog_write_and_stop():
    session, manager = make_manager()
    out = manager.start_manual(4)
    assert out["phase"] == "manual"
    assert out["manualAxis"] == 4
    manager.jog(1)
    assert manager.lib_sessions[-1].jog == [1]
    manager.jog(0)
    assert manager.lib_sessions[-1].jog[-1] == 0
    out = manager.manual_write()
    assert out["ok"] is True
    assert out["manualAxis"] is None
    assert out["holding"] is True
    assert out["results"][0]["axis"] == 4
    out = manager.stop()
    assert out["active"] is False
    assert out["holding"] is False
    assert out["phase"] == "done"


def test_manual_cancel_disables_and_returns_to_idle():
    session, manager = make_manager()
    manager.start_manual(5)
    out = manager.manual_cancel()
    assert out["active"] is False
    assert out["holding"] is False
    assert out["phase"] == "idle"
    assert manager.lib_sessions[-1].closed is True


def test_open_error_maps_to_stable_reason():
    session, manager = make_manager()
    def factory(arm, **kw):
        s = FakeLibSession(arm, **kw)
        s.open_error = FirmwareTooOldError("Litearm1.14.1-7J", (1, 14, 2))
        manager.lib_sessions.append(s)
        return s
    manager._session_factory = factory
    with pytest.raises(ZeroingError) as info:
        manager.start_auto()
    assert info.value.reason == "firmware_too_old"
    assert wait_until(lambda: manager.status()["phase"] == "failed")
    st = manager.status()
    assert st["error"]["reason"] == "firmware_too_old"
    assert st["active"] is False


def test_session_blocks_other_commands_while_zeroing_busy():
    session = Session(fake=True, poll_period=0.02, state_push_interval=0.05)
    assert session.connect() is True
    assert wait_until(lambda: session.connected)

    class BusyManager:
        def __init__(self):
            self.stopped = False
            self.stop_requested = False

        def busy(self):
            return True

        def holding(self):
            return False

        def limits_fault(self):
            return False

        def abort_holding(self):
            pass

        def release_hold(self, *, disable: bool = True):
            return False

        def status(self):
            return {"rev": 1, "active": True, "phase": "seeking"}

        def request_stop(self):
            self.stop_requested = True

        def stop(self):
            self.stopped = True
            return self.status()

        def wait_stopped(self, timeout=None):
            return True

        def reset(self):
            pass

    manager = BusyManager()
    session._zeroing = manager  # type: ignore[assignment]
    try:
        with pytest.raises(MotionBusyError):
            session.execute("movej", {"q": [0.0] * 7, "speed": 0.3})
        # Session-free status remains available.
        assert session.execute("zero_state")["phase"] == "seeking"
        # The dedicated stop is admitted even while the job is active.
        assert session.execute("zero_stop")["active"] is True
        assert manager.stopped is True
        # Energy-down commands are admitted too and ask the job to stop.
        session.execute("estop", {})
        assert manager.stop_requested is True
    finally:
        session.close()


def test_holding_is_not_busy_and_restores_limits_for_other_reads():
    session, manager = make_manager()
    manager.start_auto([7])
    assert wait_until(lambda: manager.status()["phase"] == "holding")
    lib = manager.lib_sessions[-1]
    assert manager.busy() is False
    assert manager.holding() is True
    assert lib.link.restore_calls == 1
    assert lib.link._widened == set()

    # The next zeroing job reuses the session and re-widens the RAM limits.
    manager.start_manual(4)
    assert manager.busy() is True
    assert manager.holding() is False
    assert lib.link.widen_calls == 1
    assert lib.link._widened == set(range(1, 8))
    manager.stop()


def test_release_hold_hands_off_without_disabling():
    session, manager = make_manager()
    manager.start_auto([7])
    assert wait_until(lambda: manager.status()["phase"] == "holding")
    lib = manager.lib_sessions[-1]
    assert manager.release_hold(disable=False) is True
    assert lib.closed is True
    assert lib.controlling_at_close is False
    assert lib.bus.stopped is True
    st = manager.status()
    assert st["active"] is False
    assert st["holding"] is False
    assert st["ok"] is True
    assert st["phase"] == "done"
    assert manager.holding() is False
    assert manager.busy() is False


def test_abort_holding_closes_idle_session():
    session, manager = make_manager()
    manager.start_auto([7])
    assert wait_until(lambda: manager.status()["phase"] == "holding")
    lib = manager.lib_sessions[-1]
    manager.abort_holding()
    assert lib.closed is True
    assert lib.bus.stopped is True
    st = manager.status()
    assert st["holding"] is False
    assert st["active"] is False
    assert st["ok"] is True
    assert st["phase"] == "done"


def test_restore_failure_blocks_new_zeroing_and_motion_handoff():
    def configure(lib):
        lib.link.fail_restore = [2]
        lib.link._orig_limits = {1: (-1.745, 1.745)}

    session, manager = make_manager(configure=configure)
    manager.start_auto([7])
    assert wait_until(lambda: manager.status()["phase"] == "holding")
    st = manager.status()
    assert st["holding"] is True
    assert st["ok"] is True
    assert st["error"]["reason"] == "limits_restore_failed"
    assert st["error"]["detail"]["axes"] == [2]
    assert manager.limits_fault() is True

    for start in (lambda: manager.start_auto([6]),
                  lambda: manager.start_manual(4),
                  lambda: manager.home()):
        with pytest.raises(ZeroingError) as info:
            start()
        assert info.value.reason == "limits_restore_failed"

    # 运动交棒被拒绝，保持会话继续持有机械臂
    with pytest.raises(ZeroingError) as info:
        manager.release_hold(disable=False)
    assert info.value.reason == "limits_restore_failed"
    assert manager.holding() is True
    assert manager.lib_sessions[-1].closed is False

    # 停止/重连重置仍可用；断开不能证明限位已恢复，故障保留到回读确认
    out = manager.stop()
    assert out["holding"] is False
    assert manager.limits_fault() is True
    manager.reset()
    assert manager.status()["phase"] == "idle"
    assert manager.limits_fault() is True
    assert manager.status()["error"]["reason"] == "limits_restore_failed"

    bad = SimpleNamespace(params=SimpleNamespace(
        get_joint_param=lambda idx: SimpleNamespace(
            idx=idx, q_min=-12.566, q_max=12.566)))
    assert manager.verify_restore(bad) is False
    assert manager.limits_fault() is True
    good = SimpleNamespace(params=SimpleNamespace(
        get_joint_param=lambda idx: SimpleNamespace(
            idx=idx, q_min=-1.745, q_max=1.745)))
    assert manager.verify_restore(good) is True
    assert manager.limits_fault() is False
    assert manager.status()["error"] is None


def test_rejected_outside_limit_axis_is_blocked():
    def configure(lib):
        lib.link._orig_limits = {3: (-3.0715, 0.0175)}
        lib.link.fail_restore = [4]
        lib.snapshot_q = {4: 0.019}

    session, manager = make_manager(configure=configure)
    manager.start_auto([7])
    assert wait_until(lambda: manager.status()["phase"] == "holding")
    lib = manager.lib_sessions[-1]
    assert lib.link.restore_calls == 1
    st = manager.status()
    assert st["error"]["reason"] == "limits_restore_failed"
    assert st["error"]["detail"]["axes"] == [4]
    with pytest.raises(ZeroingError) as info:
        manager.release_hold(disable=False)
    assert info.value.reason == "limits_restore_failed"
    out = manager.stop()
    assert out["holding"] is False
    assert manager.limits_fault() is True
    assert manager.status()["error"]["detail"]["axes"] == [4]


class HoldingManager:
    def __init__(self, *, fault: bool = False):
        self.holding_flag = True
        self.fault = fault
        self.release_calls: list[bool] = []
        self.aborted = 0

    def busy(self):
        return False

    def holding(self):
        return self.holding_flag

    def limits_fault(self):
        return self.fault

    def limits_error(self):
        return ZeroingError(
            "limits_restore_failed", "固件 RAM 软限位恢复未确认。",
            message_en="Firmware RAM soft-limit restore is unconfirmed.",
            detail={"axes": [2]})

    def release_hold(self, *, disable: bool = True):
        if not self.holding_flag:
            return False
        self.release_calls.append(disable)
        self.holding_flag = False
        return True

    def abort_holding(self):
        self.aborted += 1
        self.holding_flag = False

    def status(self):
        return {"rev": 1, "active": True, "phase": "holding", "holding": True}

    def request_stop(self):
        pass

    def wait_stopped(self, timeout=None):
        return True

    def stop(self):
        return self.status()

    def reset(self):
        pass


def test_holding_allows_reads_and_motion_takes_over():
    session = Session(fake=True, poll_period=0.02, state_push_interval=0.05)
    assert session.connect() is True
    assert wait_until(lambda: session.connected)
    manager = HoldingManager()
    session._zeroing = manager  # type: ignore[assignment]
    try:
        assert session.motion_in_flight() is False
        params = session.execute("get_joint_params", {})
        assert len(params) == 7
        assert manager.release_calls == []

        session.execute("movej", {"q": [0.0] * 7, "speed": 0.3})
        assert manager.release_calls == [False]

        manager.holding_flag = True
        session.execute("clear_faults", {})
        assert manager.release_calls == [False, True]

        manager.holding_flag = True
        session.execute("estop", {})
        assert manager.aborted == 1
    finally:
        session.close()


def test_limits_fault_blocks_motion_but_allows_stop_and_energy_down():
    session = Session(fake=True, poll_period=0.02, state_push_interval=0.05)
    assert session.connect() is True
    assert wait_until(lambda: session.connected)
    manager = HoldingManager(fault=True)
    session._zeroing = manager  # type: ignore[assignment]
    try:
        saves = []
        session._arm.save_params = lambda: saves.append(1)
        for method, params in (("movej", {"q": [0.0] * 7, "speed": 0.3}),
                               ("home", {}),
                               ("zero_g_start", {}),
                               ("trajectory_record", {}),
                               ("save_params", {})):
            with pytest.raises(ZeroingError) as info:
                session.execute(method, params)
            assert info.value.reason == "limits_restore_failed"
        assert manager.release_calls == []
        assert saves == []

        # 停止与降能量命令仍可用
        assert session.execute("zero_stop")["phase"] == "holding"
        session.execute("estop", {})
        session.execute("disable", {})
        assert manager.aborted == 2
    finally:
        session.close()


def test_save_params_rechecks_limits_fault_after_releasing_hold():
    session = Session(fake=True, poll_period=0.02, state_push_interval=0.05)
    assert session.connect() is True
    assert wait_until(lambda: session.connected)

    class LateFaultManager(HoldingManager):
        def __init__(self):
            super().__init__(fault=False)

        def release_hold(self, *, disable: bool = True):
            ok = super().release_hold(disable=disable)
            if disable and ok:
                self.fault = True
            return ok

    manager = LateFaultManager()
    session._zeroing = manager  # type: ignore[assignment]
    saves = []
    session._arm.save_params = lambda: saves.append(1)
    try:
        with pytest.raises(ZeroingError) as info:
            session.execute("save_params", {})
        assert info.value.reason == "limits_restore_failed"
        assert manager.release_calls == [True]
        assert saves == []
        session.execute("disable", {})
        assert manager.aborted == 1
    finally:
        session.close()


def test_ws_handshake_sends_zero_state_and_zero_stop_bypasses_queue():
    assert _is_energy_down_frame(
        '{"t":"cmd","m":"zero_stop","p":{}}') is True
    session = Session(fake=True, reconnect=False)
    app = create_app(session, version="9.9.9-test",
                     repo_dist=Path("/nonexistent-ui"))
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                frames = []
                for _ in range(10):
                    frame = ws.receive_json()
                    frames.append(frame)
                    if frame.get("t") == "zero_state":
                        break
                assert frames[-1]["t"] == "zero_state"
                assert frames[-1]["phase"] == "idle"
                assert frames[-1]["active"] is False
    finally:
        session.close()


def test_hold_restores_other_axes_and_reports_all_failures():
    limits = [(-1, 1)] * 7
    q = {4: 1.1}

    def get(idx):
        lo, hi = limits[idx]
        return SimpleNamespace(idx=idx, q_min=lo, q_max=hi)

    def write(idx, lo, hi):
        if idx == 1 and lo == -1:
            raise OSError("J2 write failed")
        if not lo <= q.get(idx + 1, 0) <= hi:
            raise ValueError("firmware rejected limits excluding current position")
        limits[idx] = (lo, hi)

    params = SimpleNamespace(get_joint_param=get, set_joint_limits=write)
    link = FirmwareLink(arm=SimpleNamespace(params=params, fw_version=(1, 14, 2)))
    link.open()
    # J6 is back in range even though the host's last snapshot is stale.
    session = SimpleNamespace(link=link, snapshot=lambda: {"q": {4: 1.1, 6: 1.1}})
    assert _restore_limits_for_hold(session) == [2, 4]
    assert link.pending_restore() == [2, 4]
    assert [i + 1 for i, pair in enumerate(limits) if pair != (-1, 1)] == [2, 4]


def test_interrupted_restore_preserves_pending_axes():
    def interrupted():
        raise OSError("link lost")

    link = SimpleNamespace(restore_limits=interrupted, pending_restore=lambda: [2, 4])
    assert _restore_limits_for_hold(SimpleNamespace(link=link)) == [2, 4]
    link.pending_restore = interrupted
    assert _restore_limits_for_hold(SimpleNamespace(link=link)) == list(range(1, 8))


@pytest.fixture
def recovery_arm():
    limits = [(-1.0, 1.0)] * 7

    def get(idx):
        lo, hi = limits[idx]
        return SimpleNamespace(idx=idx, q_min=lo, q_max=hi)

    return SimpleNamespace(params=SimpleNamespace(get_joint_param=get), limits=limits)


@pytest.mark.parametrize("crash", [True, False])
def test_restart_after_widen_requires_original_limits(recovery_arm, crash):
    arm = recovery_arm
    _, first = make_manager()
    first.load_limits("arm-A", arm)
    lib = first._open_session(arm, None, threading.Event())
    path = zeroing_limits.record_path("arm-A")
    assert len(zeroing_limits.load(path)) == 7
    arm.limits[1] = (-12.566, 12.566)
    if not crash:
        lib.link._orig_limits = {1: (-1, 1)}
        lib.link.fail_restore = [2]
        first._close_session()
        assert zeroing_limits.load(path) == {2: (-1, 1)}
        # A later tuning edit to a confirmed joint must not block recovery.
        arm.limits[0] = (-0.8, 0.8)

    _, restarted = make_manager()
    restarted.load_limits(None, arm)
    assert restarted.limits_fault()
    assert not restarted.verify_restore(arm)
    restarted.load_limits("arm-B", object())
    assert not restarted.limits_fault()
    assert path.exists()
    restarted.load_limits("arm-A", arm)
    assert restarted.limits_fault()
    assert not restarted.verify_restore(arm)
    with pytest.raises(ZeroingError, match="RAM"):
        restarted.start_auto([1])
    arm.limits[1] = (-1, 1)
    assert restarted.verify_restore(arm)
    assert not restarted.limits_fault()
    assert not path.exists()


@pytest.mark.parametrize("pending", [[], [2], list(range(1, 8))])
def test_hold_and_close_do_not_rewrite_unchanged_limits(recovery_arm, monkeypatch, pending):
    writes = []
    save = zeroing_limits.save

    def track(path, limits):
        writes.append(sorted(limits))
        save(path, limits)

    monkeypatch.setattr(zeroing_limits, "save", track)
    _, manager = make_manager()
    manager.load_limits("arm-A", recovery_arm)
    lib = manager._open_session(recovery_arm, None, threading.Event())
    lib.link._orig_limits = {j - 1: (-1, 1) for j in pending}
    lib.link.fail_restore = pending
    manager._record_restore(lib, _restore_limits_for_hold(lib))
    manager._close_session()
    all_joints = list(range(1, 8))
    assert writes == ([all_joints, pending] if pending != all_joints else [all_joints])


def test_recovery_write_failure_prevents_widen(tmp_path, recovery_arm):
    _, manager = make_manager()
    arm = recovery_arm
    manager.load_limits("arm-A", arm)
    (tmp_path / "zeroing").touch()
    with pytest.raises(OSError):
        manager._open_session(arm, None, threading.Event())
    assert not manager.lib_sessions


def test_late_close_and_readback_cannot_clear_another_arms_record(recovery_arm):
    _, manager = make_manager()
    arm = recovery_arm
    manager.load_limits("arm-A", arm)
    manager._open_session(arm, None, threading.Event())
    path = zeroing_limits.record_path("arm-B")
    zeroing_limits.save(path, {4: (-1, 1)})
    manager.load_limits("arm-B", object())
    manager._close_session()
    assert not manager.verify_restore(arm)
    assert manager.status()["error"]["detail"]["axes"] == [4]
    assert zeroing_limits.load(path) == {4: (-1, 1)}
