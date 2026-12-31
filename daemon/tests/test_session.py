"""会话单测 —— 命令白名单、运动互斥、参数校验, 以及 `--fake` 模式的全流程。

全部用例都在 `litearm.testing.FakeTransport` 上跑, **不碰真硬件**、不需要串口。
"""
from __future__ import annotations

import statistics
import threading
import time
from types import SimpleNamespace
from typing import Optional

import litearm
import pytest
from litearm import Arm
from litearm import _protocol as P

from litearm_studio_daemon import activation
from litearm_studio_daemon.errors import (
    MotionBusyError,
    NotConnectedCommandError,
    PortChangeWhileConnectedError,
    UpdateInProgressError,
    UnknownCommandError,
)
from litearm_studio_daemon.budgets import (
    HOME_TIMEOUT_MAX_S,
    HOME_TIMEOUT_MIN_S,
    MOVE_PATH_TIMEOUT_MIN_S,
    home_timeout_s,
    joint_move_timeout_s,
)
from litearm_studio_daemon.session import (
    COMMANDS,
    ENERGY_DOWN_COMMANDS,
    MOTION_COMMANDS,
    MOTION_UNKNOWN_MAX_S,
    PARAM_MODEL_COMMANDS,
    READ_COMMANDS,
    READBACK_COMMANDS,
    TAKEOVER_COMMANDS,
    Session,
    _LatestWinsExecutor,
    build_fake_transport_factory,
)

Q7 = [0.1, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
POSE = [0.30, 0.0, 0.40, 3.1416, 0.0, 0.0]


def _reason_pairs(doc) -> list:
    return [(r["joint"], r["reason"]) for r in (doc or {}).get("faultReasons") or []]


def _wait(pred, timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(0.02)
    return False


def _median_sleep(duration: float, count: int = 10) -> float:
    """Median wall time of `time.sleep(duration)` — a timer-resolution probe."""
    samples = []
    for _ in range(count):
        t0 = time.perf_counter()
        time.sleep(duration)
        samples.append(time.perf_counter() - t0)
    return statistics.median(samples)


@pytest.fixture
def fake_session():
    """已连上的假会话 —— 用完必须 `close()` (它带一条轮询线程 + 一个执行器)。"""
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05)
    assert s.connect() is True
    assert _wait(lambda: s.connected), f"假会话没连上: {s.arm_info()}"
    try:
        yield s
    finally:
        s.close()


# ------------------------------------------------------------------ 连接/断开

def test_fake_connect_reports_firmware_and_joint_count(fake_session: Session) -> None:
    info = fake_session.arm_info()
    assert info["status"] == "connected"
    assert info["firmware"].startswith("Litearm")
    assert info["n"] == 7
    assert info["error"] is None


def test_connect_is_idempotent(fake_session: Session) -> None:
    assert fake_session.connect() is True       # 已连接 ⇒ no-op
    assert fake_session.connected is True


def test_arm_info_reports_both_cartesian_causes(fake_session: Session) -> None:
    """`cart` 为假有**两种**成因, 两个字段都要发 —— 少一个, 前端就只能猜。

    SDK 探测固件的笛卡尔规划能力时, 若那三帧全无应答 (本硬件的 USB CDC 上行有已知
    丢帧), 它会 fail-closed 地当"不支持", 同时把这一情形单独记进 `_cart_probe_silent`
    (`litearm/cart.py:881`), 好让报错能与"固件确报不支持"**分别措辞**。两者都要把
    笛卡尔关掉 —— 但**下一步动作不同**: 一个是刷固件, 一个是查链路。

    ⚠ 以前只发 `cart`, 于是"没问出来"在界面上被说成了"固件没编": 操作员被推去刷固件,
    而线缆才是问题。
    """
    info = fake_session.arm_info()
    assert "cart" in info, info
    assert "cartProbeSilent" in info, info

    arm = fake_session._arm

    arm._cart_supported = False
    arm._cart_probe_silent = True
    info = fake_session.arm_info()
    assert info["cart"] is False
    assert info["cartProbeSilent"] is True

    arm._cart_supported = False
    arm._cart_probe_silent = False
    info = fake_session.arm_info()
    assert info["cart"] is False
    assert info["cartProbeSilent"] is False


def test_arm_info_tolerates_an_sdk_without_the_probe_flag(fake_session: Session) -> None:
    """旧 SDK 没有 `_cart_probe_silent` ⇒ 如实回"不是探测没答", 不许抛。

    缺字段时按"固件确报不支持"说, 与加这个字段之前的行为一致 —— 那种说法可能不准,
    但不会因为一个 `getattr` 失败把整条连接路径炸掉。
    """
    arm = fake_session._arm
    if hasattr(arm, "_cart_probe_silent"):
        del arm._cart_probe_silent
    arm._cart_supported = False
    assert fake_session.arm_info()["cartProbeSilent"] is False


def test_connect_with_a_different_port_while_connected_is_refused(
        fake_session: Session) -> None:
    """已连着时指了另一个口 ⇒ **响亮拒绝**, 链路留在原口。

    ⚠ 上一版 `connect(port)` 在这里返回 `True` 并把 `port` 丢掉: 前端/文档都以为
    "显式指定的口不做退让", 实际是"我选了 ACM0"与"链路还在 ACM1"同时成立 —— 这正是
    这个功能要消灭的失败形状 (issue #70 review 的 blocker 1)。
    """
    assert fake_session.arm_info()["port"] == "fake"
    with pytest.raises(PortChangeWhileConnectedError) as exc:
        fake_session.connect("/dev/ttyACM0")
    assert exc.value.connected == "fake"
    assert exc.value.requested == "/dev/ttyACM0"
    assert "换口请先断开" in str(exc.value)

    # 链路没被挪走, 也还连着。
    assert fake_session.connected is True
    assert fake_session.arm_info()["port"] == "fake"

    # 不带口 / 指的就是当前口 ⇒ 仍是幂等 no-op (页面每次加载自动发的那条走这里)。
    assert fake_session.connect() is True
    assert fake_session.connect("fake") is True
    assert fake_session.connected is True


def test_connect_without_device_lands_in_error_not_crash() -> None:
    """没有设备时把原因报出来, 而不是抛栈 —— 前端要看到「为什么没连上」。"""
    s = Session(port_finder=lambda: None)
    try:
        assert s.connect() is True              # 立刻回: 握手在命令执行器上跑
        assert _wait(lambda: s.arm_info()["status"] == "error", timeout=5.0)
        assert "未发现 STM32 CDC" in (s.arm_info()["error"] or "")
    finally:
        s.close()


def test_disconnect_is_idempotent(fake_session: Session) -> None:
    assert fake_session.disconnect() is True
    assert fake_session.disconnect() is False   # 已经断了 ⇒ no-op


# ------------------------------------------------------------ 退出不主动失能

def _record_disable(s: Session) -> list[str]:
    """把已连接会话的 `arm.disable` 换成记录器, 用来断言收尾/断开没有失能。"""
    arm = s._arm
    seen: list[str] = []
    real = arm.disable

    def fake_disable() -> None:
        seen.append("disable")
        real()

    arm.disable = fake_disable  # type: ignore[method-assign]
    return seen


def test_close_does_not_de_energize_the_arm() -> None:
    """进程收尾只关会话: 使能状态留在固件里, 由操作员在关窗前决定要不要失能。"""
    s = Session(fake=True)
    try:
        assert s.connect() is True
        assert _wait(lambda: s.connected), "假会话没连上"
        seen = _record_disable(s)
        s.close()
        assert seen == [], "close() 不该失能"
    finally:
        s.close()


def test_disconnect_does_not_de_energize() -> None:
    """断开 ≠ 退出: 两者都只结束会话, 不碰使能状态。"""
    s = Session(fake=True)
    try:
        assert s.connect() is True
        assert _wait(lambda: s.connected), "假会话没连上"
        seen = _record_disable(s)
        assert s.disconnect() is True
        assert seen == [], "disconnect() 不该失能"
    finally:
        s.close()


def test_disconnect_during_the_handshake_cancels_the_connect(monkeypatch,
                                                             ) -> None:
    """握手在途时按断开, 不许被握手完成覆盖成 connected。

    ⚠ 上一版 `disconnect()` 只看「这一刻有没有 arm」, 而握手期间 arm 还是 None ⇒
    它报了 disconnected 就返回, 随后 `_open` 把会话连上 —— 用户看到已断开, 串口却
    被占着。这条用例把「代次作废」钉住。
    """
    real_connect = Arm.connect

    def slow_connect(self, *args, **kwargs):
        time.sleep(0.4)
        return real_connect(self, *args, **kwargs)

    monkeypatch.setattr(Arm, "connect", slow_connect)
    s = Session(fake=True)
    try:
        assert s.connect() is True
        assert s.arm_info()["status"] == "connecting"
        assert s.disconnect() is True          # 取消了一次在途握手, 不是 no-op
        assert s.arm_info()["status"] == "disconnected"
        time.sleep(0.6)                        # 等握手真的跑完
        info = s.arm_info()
        assert info["status"] == "disconnected", f"握手把断开覆盖了: {info}"
        assert s.connected is False
    finally:
        s.close()


def test_a_handshake_failure_after_disconnect_is_not_reported_as_error(
        monkeypatch) -> None:
    """断开之后的握手失败不许把状态改写成 error —— 用户按的是断开, 不是连接失败。"""

    def failing_connect(self, *args, **kwargs):
        time.sleep(0.3)
        raise litearm.TransportError("握手失败")

    monkeypatch.setattr(Arm, "connect", failing_connect)
    s = Session(fake=True)
    try:
        assert s.connect() is True
        assert s.disconnect() is True
        time.sleep(0.5)
        info = s.arm_info()
        assert info["status"] == "disconnected", f"被改成了 {info['status']}"
        assert info["error"] is None
    finally:
        s.close()


# ------------------------------------------------------------------ 命令白名单

def test_unknown_command_is_rejected(fake_session: Session) -> None:
    with pytest.raises(UnknownCommandError):
        fake_session.execute("launch_missiles", {})


def test_whitelist_has_no_teleop_or_trajectory_leftovers() -> None:
    """范围收敛的哨兵: 白名单里不许再出现遥操/轨迹类的入口。"""
    for banned in ("enter_teleop", "exit_teleop", "play_trajectory",
                   "record_trajectory", "list_trajectories"):
        assert banned not in COMMANDS


def test_commands_require_a_connected_session() -> None:
    s = Session(port_finder=lambda: None)
    try:
        with pytest.raises(NotConnectedCommandError):
            s.execute("enable", {})
    finally:
        s.close()


# ------------------------------------------------------------------ 运动互斥

def test_second_motion_command_is_rejected_while_one_is_in_flight(
        fake_session: Session) -> None:
    fake_session._motion_count = 1              # 模拟"已有运动在途"
    try:
        with pytest.raises(MotionBusyError):
            fake_session.execute("movej", {"q": Q7})
        assert fake_session.motion_in_flight() is True
    finally:
        fake_session._motion_count = 0


def test_zero_gravity_start_is_rejected_while_a_motion_is_in_flight(
        fake_session: Session) -> None:
    """运动中进入零重力会丢掉在途关节目标, 必须立刻拒绝 (issue #346)。"""
    fake_session._motion_count = 1
    try:
        with pytest.raises(MotionBusyError) as exc:
            fake_session.execute("zero_g_start", {})
        assert "zero_g_start" in str(exc.value)
        assert fake_session._zero_g_since is None
    finally:
        fake_session._motion_count = 0

    # 超时后结果未知同样算在飞 —— 臂可能还在走, 也不许进入零重力。
    with fake_session._lock:
        fake_session._mark_motion_unknown_locked()
    try:
        with pytest.raises(MotionBusyError):
            fake_session.execute("zero_g_start", {})
    finally:
        with fake_session._lock:
            fake_session._clear_motion_unknown_locked()


def test_the_update_gate_refuses_motion_before_it_counts_as_in_flight(
        fake_session: Session) -> None:
    """安装占位与运动准入在同一个临界区 —— 不会"已经放行、还没计入在飞"。"""
    fake_session.set_command_gate(lambda method: method == "movej")
    try:
        with pytest.raises(UpdateInProgressError):
            fake_session.execute("movej", {"q": Q7})
        assert fake_session.motion_in_flight() is False

        # 写命令同样被挡; 闸门不关心的只读命令照常执行。
        fake_session.set_command_gate(lambda method: method == "set_payload")
        with pytest.raises(UpdateInProgressError):
            fake_session.execute("set_payload", {"mass": 1.0})
        fake_session.execute("get_tcp", {})
    finally:
        fake_session.set_command_gate(None)


def test_energy_down_commands_are_never_blocked_by_the_motion_mutex(
        fake_session: Session) -> None:
    """急停/失能必须永远可达 —— 这正是原则 4 要的。"""
    fake_session._motion_count = 1
    try:
        fake_session.execute("estop", {})       # 不抛
    finally:
        fake_session._motion_count = 0


def test_energy_down_commands_run_while_a_motion_is_still_in_flight(
        fake_session: Session) -> None:
    """急停不许**排队**等运动结束 (计划 3.2「永远可达」)。

    ⚠ 只在准入处豁免运动互斥是不够的: 所有 SDK 调用原本共用同一条单线程执行器,
    于是 `estop` 虽然过了互斥判定, 仍要等阻塞到 `move_timeout` 的 `movej` 结束。
    上一版实测按住 2s 的 movej 时 `estop` 要等 1.8s 才返回。这条用例把「并行」钉住。
    """
    arm = fake_session._arm
    real_movej = arm.movej
    started = threading.Event()

    def slow_movej(*args, **kwargs):
        started.set()
        time.sleep(0.6)
        return real_movej(*args, **kwargs)

    arm.movej = slow_movej  # type: ignore[method-assign]
    mover = threading.Thread(
        target=lambda: fake_session.execute("movej", {"q": Q7, "speed": 0.3}))
    mover.start()
    try:
        assert started.wait(2.0), "movej 没跑起来 —— 用例前提不成立"
        t0 = time.monotonic()
        assert fake_session.execute("estop", {}) is None
        estop_dt = time.monotonic() - t0
        # 运动仍在飞 —— 急停是在它**中间**执行的, 不是等它结束。
        assert fake_session.motion_in_flight() is True
        assert estop_dt < 0.3, f"estop 排在了运动后面 ({estop_dt:.3f}s)"
    finally:
        mover.join()


def test_get_tcp_runs_while_a_motion_is_still_in_flight(
        fake_session: Session) -> None:
    """位姿读取必须与运动**并行** —— 否则运动期间 X/Y/Z 会冻结。

    ⚠ 这条钉的是 `READ_COMMANDS` 走 `_read_executor` 这件事: 只把 `get_tcp` 排除出
    运动互斥是不够的, 它仍会排在阻塞到 `move_timeout` 的 `movej` 后面 (实测 2s 的
    movej 会让 `get_tcp` 等 1.8s)。位姿轮询恰恰在最需要它的时候被冻住。
    """
    arm = fake_session._arm
    real_movej = arm.movej
    started = threading.Event()
    release = threading.Event()

    def slow_movej(*args, **kwargs):
        started.set()
        release.wait(2.0)
        return real_movej(*args, **kwargs)

    arm.movej = slow_movej  # type: ignore[method-assign]
    mover = threading.Thread(
        target=lambda: fake_session.execute("movej", {"q": Q7, "speed": 0.3}))
    mover.start()
    try:
        assert started.wait(2.0), "movej 没跑起来 —— 用例前提不成立"
        t0 = time.monotonic()
        pose = fake_session.execute("get_tcp", {})
        read_dt = time.monotonic() - t0
        assert isinstance(pose, (list, tuple)) and len(pose) == 6, pose
        # 运动仍在飞 —— 位姿是在它**中间**读到的, 不是等它停稳之后。
        assert fake_session.motion_in_flight() is True
        assert read_dt < 0.3, f"get_tcp 排在了运动后面 ({read_dt:.3f}s)"
    finally:
        release.set()
        mover.join()


def test_tuning_snapshot_runs_while_a_motion_is_still_in_flight(
        fake_session: Session) -> None:
    """参数快照走只读读回通道, 不排在阻塞到位的 `movej` 后面 (issue #377)。"""
    arm = fake_session._arm
    real_movej = arm.movej
    started = threading.Event()
    release = threading.Event()

    def slow_movej(*args, **kwargs):
        started.set()
        release.wait(2.0)
        return real_movej(*args, **kwargs)

    arm.movej = slow_movej  # type: ignore[method-assign]
    mover = threading.Thread(
        target=lambda: fake_session.execute("movej", {"q": Q7, "speed": 0.3}))
    mover.start()
    try:
        assert started.wait(2.0), "movej 没跑起来 —— 用例前提不成立"
        t0 = time.monotonic()
        snap = fake_session.execute("tuning_snapshot", {})
        read_dt = time.monotonic() - t0
        assert isinstance(snap, dict) and "joints" in snap, snap
        assert fake_session.motion_in_flight() is True
        assert read_dt < 1.0, f"tuning_snapshot 排在了运动后面 ({read_dt:.3f}s)"
    finally:
        release.set()
        mover.join()


def test_tuning_snapshot_serializes_with_param_commands(
        fake_session: Session) -> None:
    """读回通道与 `_executor` 上的参数命令共享应答队列, 必须经 `_param_gate` 串行。"""
    started = threading.Event()
    release = threading.Event()
    real = fake_session._tuning_snapshot

    def slow_snapshot(arm):
        started.set()
        release.wait(2.0)
        return real(arm)

    fake_session._tuning_snapshot = slow_snapshot  # type: ignore[method-assign]
    snapshotter = threading.Thread(
        target=lambda: fake_session.execute("tuning_snapshot", {}))
    reader: Optional[threading.Thread] = None
    snapshotter.start()
    try:
        assert started.wait(2.0), "tuning_snapshot 没跑起来"
        reader = threading.Thread(
            target=lambda: fake_session.execute("get_joint_params", {}))
        reader.start()
        time.sleep(0.2)
        assert reader.is_alive(), "get_joint_params 没有等 _param_gate"
    finally:
        release.set()
        snapshotter.join()
        if reader is not None:
            reader.join()


def test_a_cartesian_move_serializes_pose_reads(fake_session: Session) -> None:
    """`move_l` 收尾自己会调 `get_tcp`, 只读通道必须等它跑完再读。

    ⚠ 线上没有请求 id: 两条**同名** `get_tcp` 并发时, 后一条写之前的清队会吃掉
    前一条的应答。`move_l` 的 `_tcp_reached` 正是这样一条内部 `get_tcp`, 所以
    整条 `move_l` 持 `_tcp_gate`。这条用例把"读要等"钉住。
    """
    arm = fake_session._arm
    real_move_l = arm.move_l
    started = threading.Event()
    release = threading.Event()

    def slow_move_l(*args, **kwargs):
        started.set()
        release.wait(2.0)
        return real_move_l(*args, **kwargs)

    arm.move_l = slow_move_l  # type: ignore[method-assign]
    mover = threading.Thread(
        target=lambda: fake_session.execute("movel", {"pose": POSE, "speed": 0.3}))
    reader: Optional[threading.Thread] = None
    mover.start()
    try:
        assert started.wait(2.0), "movel 没跑起来 —— 用例前提不成立"
        reader = threading.Thread(
            target=lambda: fake_session.execute("get_tcp", {}))
        reader.start()
        time.sleep(0.2)
        assert reader.is_alive(), "get_tcp 没有等 move_l 的 _tcp_gate"
    finally:
        release.set()
        mover.join()
        if reader is not None:
            reader.join()


def test_a_move_timeout_keeps_the_arm_marked_moving_until_it_settles(
        fake_session: Session) -> None:
    """超时只是"停止等待", 不是"臂停了" —— 状态不许立刻翻成 ready (issue #249)。

    旧实现会在 `finally` 里把 `_motion_count` 清零, 于是顶栏报 ready、下一条运动
    也能下发, 而臂可能还在走。现在超时后进入"结果未知", 直到连续观察到静止帧。
    """
    assert _wait(lambda: fake_session.state() is not None)
    fake_session.execute("enable", {})
    assert _wait(lambda: bool((fake_session.state() or {}).get("enabled"))), \
        "假臂没使能 —— 状态串会先落 disabled，测不出 moving"
    arm = fake_session._arm

    def timed_out(*_a, **_k):
        raise litearm.MotionTimeoutError("未到位, 超时 15.0s")

    arm.movej = timed_out  # type: ignore[method-assign]

    with pytest.raises(litearm.MotionTimeoutError):
        fake_session.execute("movej", {"q": Q7})
    assert fake_session.motion_in_flight() is True
    assert _wait(lambda: (fake_session.state() or {}).get("state") == "moving"), \
        f"超时后状态应仍为 moving, 实际 {fake_session.state()}"

    # 假设备的 q 不再变化且 cart_busy=False ⇒ 连续静止窗口满足后清掉 unknown,
    # 状态回到 ready。
    assert _wait(lambda: not fake_session.motion_in_flight(), timeout=5.0)
    assert _wait(lambda: (fake_session.state() or {}).get("state") == "ready"), \
        f"静止后状态应回到 ready, 实际 {fake_session.state()}"


def test_a_move_timeout_blocks_plain_motions_but_allows_a_takeover(
        fake_session: Session) -> None:
    assert _wait(lambda: fake_session.state() is not None)
    arm = fake_session._arm
    real_movej = arm.movej
    calls: list[str] = []

    def fake_movej(q, speed=1.0):
        calls.append("takeover")
        return real_movej(q, speed)

    def timed_out(*_a, **_k):
        raise litearm.MotionTimeoutError("未到位")

    # 先造一个"结果未知" (超时), 再让 fake_movej 恢复可用。
    arm.movej = timed_out  # type: ignore[method-assign]
    with pytest.raises(litearm.MotionTimeoutError):
        fake_session.execute("movej", {"q": Q7})
    arm.movej = fake_movej  # type: ignore[method-assign]

    with pytest.raises(MotionBusyError):
        fake_session.execute("movej", {"q": Q7})
    fake_session.execute("movej", {"q": Q7, "supersede": True})
    assert calls == ["takeover"]
    # 接管成功到位 ⇒ 旧的"结果未知"被覆盖。
    assert fake_session.motion_in_flight() is False


def test_move_path_raises_the_sdk_wait_budget_and_restores_it(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """32 路点可能超过 SDK 默认 15s —— 调用期间抬预算, 返回后恢复原值。"""
    arm = fake_session._arm
    monkeypatch.setattr(arm, "move_timeout", 15.0)
    seen: dict = {}

    def fake_move_path(poses, speed=1.0):
        seen["timeout"] = arm.move_timeout
        seen["n"] = len(poses)
        return None

    monkeypatch.setattr(arm, "move_path", fake_move_path)
    fake_session.execute("move_path", {"poses": [POSE], "speed": 0.5})
    assert seen["n"] == 1
    assert seen["timeout"] >= MOVE_PATH_TIMEOUT_MIN_S
    assert arm.move_timeout == 15.0


def test_move_path_timeout_restores_budget_and_marks_motion_unknown(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """`move_path` 的 `MotionTimeoutError` 仍要进入"结果未知", 且预算在异常路径恢复。"""
    arm = fake_session._arm
    monkeypatch.setattr(arm, "move_timeout", 15.0)
    seen: dict = {}

    def timed_out(poses, speed=1.0):
        seen["timeout"] = arm.move_timeout
        raise litearm.MotionTimeoutError("未到位, 超时")

    monkeypatch.setattr(arm, "move_path", timed_out)
    with pytest.raises(litearm.MotionTimeoutError):
        fake_session.execute("move_path", {"poses": [POSE]})
    assert seen["timeout"] >= MOVE_PATH_TIMEOUT_MIN_S
    assert arm.move_timeout == 15.0
    assert fake_session.motion_in_flight() is True


def test_cart_reply_lost_marks_motion_unknown(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """`0x4E` 应答丢失 = 结局未知, 与超时同一条处置 (闸门保持关闭)。"""
    arm = fake_session._arm

    def lost(poses, speed=1.0):
        raise litearm.CartReplyLostError("0x4E 应答丢失 —— 结局未知")

    monkeypatch.setattr(arm, "move_path", lost)
    with pytest.raises(litearm.CartReplyLostError):
        fake_session.execute("move_path", {"poses": [POSE]})
    assert fake_session.motion_in_flight() is True
    with pytest.raises(MotionBusyError):
        fake_session.execute("movej", {"q": Q7})


def test_motion_unknown_is_not_cleared_while_cart_busy() -> None:
    """`cart_busy` 为真时, 即使 q 不动也不许清 unknown (慢速段/规划中)。"""
    s = Session()
    try:
        busy = SimpleNamespace(q=[0.0] * 7, cart_busy=True)
        with s._lock:
            s._state = busy
            s._mark_motion_unknown_locked()
            t0 = time.monotonic()
            s._motion_unknown_prev_t = t0
            for i in range(1, 20):
                assert s._observe_motion_unknown_locked(
                    busy, t0 + 0.02 * i) is False
            assert s._motion_unknown is True
            # 截止时刻: 新鲜状态仍报 cart_busy ⇒ 仍不清 (臂还在动)。
            assert s._observe_motion_unknown_locked(
                busy, t0 + MOTION_UNKNOWN_MAX_S + 1.0) is False
            assert s._motion_unknown is True
            # 不再 busy (或链路状态缺失) ⇒ 清掉。
            idle = SimpleNamespace(q=[0.0] * 7, cart_busy=False)
            assert s._observe_motion_unknown_locked(
                idle, t0 + MOTION_UNKNOWN_MAX_S + 2.0) is True
            assert s._motion_unknown is False
    finally:
        s.close()


def test_motion_unknown_clears_at_deadline_when_link_state_is_gone() -> None:
    """链路断了/拿不到状态帧时, 截止窗口耗尽要能清掉 unknown (不能永远卡住)。"""
    s = Session()
    try:
        with s._lock:
            s._state = SimpleNamespace(q=[0.0] * 7, cart_busy=True)
            s._mark_motion_unknown_locked()
            assert s._observe_motion_unknown_locked(
                None, s._motion_unknown_deadline + 1.0) is True
            assert s._motion_unknown is False
    finally:
        s.close()


def test_motion_unknown_is_not_cleared_by_slow_motion_without_busy() -> None:
    """即使 cart_busy 没亮, 超过 0.1 rad/s 的慢速段也不能被当成静止。"""
    s = Session()
    try:
        with s._lock:
            q = [0.0] * 7
            s._state = SimpleNamespace(q=list(q), cart_busy=False)
            s._mark_motion_unknown_locked()
            t0 = time.monotonic()
            s._motion_unknown_prev_q = list(q)
            s._motion_unknown_prev_t = t0
            # 0.2 rad/s: 每 20ms 0.004 rad > 0.1×0.02 + 容差。
            for i in range(1, 15):
                q[0] = 0.004 * i
                st = SimpleNamespace(q=list(q), cart_busy=False)
                assert s._observe_motion_unknown_locked(
                    st, t0 + 0.02 * i) is False
            assert s._motion_unknown is True
    finally:
        s.close()


def test_motion_unknown_stays_unknown_at_deadline_while_joint_motion_continues() -> None:
    """截止窗口耗尽时若 q 仍在变化, 不能把 `motion_unknown` 清掉 (臂还在走)。"""
    s = Session()
    try:
        with s._lock:
            s._state = SimpleNamespace(q=[0.0] * 7, cart_busy=False)
            s._mark_motion_unknown_locked()
            deadline = s._motion_unknown_deadline
            s._motion_unknown_prev_q = [0.0] * 7
            s._motion_unknown_prev_t = deadline - 0.02
            moving = SimpleNamespace(q=[0.02] + [0.0] * 6, cart_busy=False)
            assert s._observe_motion_unknown_locked(
                moving, deadline + 0.02) is False
            assert s._motion_unknown is True
            stopped = SimpleNamespace(q=[0.02] + [0.0] * 6, cart_busy=False)
            assert s._observe_motion_unknown_locked(
                stopped, deadline + 0.04) is True
            assert s._motion_unknown is False
    finally:
        s.close()


def test_motion_unknown_threshold_scales_with_sample_interval() -> None:
    """位移阈值按 `0.1 rad/s × dt` 算, 不是固定 0.001 rad。"""
    s = Session()
    try:
        with s._lock:
            s._state = SimpleNamespace(q=[0.0] * 7, cart_busy=False)
            s._mark_motion_unknown_locked()
            t0 = time.monotonic()
            s._motion_unknown_prev_q = [0.0] * 7
            s._motion_unknown_prev_t = t0
            # dt=0.02s 移动 0.003 rad ⇒ 0.15 rad/s > 0.1 ⇒ 仍在动。
            st = SimpleNamespace(q=[0.003] + [0.0] * 6, cart_busy=False)
            assert s._observe_motion_unknown_locked(st, t0 + 0.02) is False
            assert s._motion_unknown_still == 0
            # dt=0.04s 同样移动 0.003 rad ⇒ 0.075 rad/s < 0.1 ⇒ 判静止一拍。
            st = SimpleNamespace(q=[0.006] + [0.0] * 6, cart_busy=False)
            assert s._observe_motion_unknown_locked(st, t0 + 0.06) is False
            assert s._motion_unknown_still == 1
    finally:
        s.close()


def test_motion_unknown_clears_only_after_the_stillness_window() -> None:
    """真正静止且不 busy: 5 拍/约 100ms 之前不清, 满足后清。"""
    s = Session()
    try:
        with s._lock:
            st = SimpleNamespace(q=[0.0] * 7, cart_busy=False)
            s._state = st
            s._mark_motion_unknown_locked()
            t0 = time.monotonic()
            s._motion_unknown_prev_q = [0.0] * 7
            s._motion_unknown_prev_t = t0
            for i in range(1, 5):
                assert s._observe_motion_unknown_locked(
                    st, t0 + 0.02 * i) is False
            assert s._motion_unknown is True
            assert s._observe_motion_unknown_locked(st, t0 + 0.12) is True
            assert s._motion_unknown is False
    finally:
        s.close()


def test_failed_supersede_does_not_clear_motion_unknown() -> None:
    """失败的接管命令不能把旧的"结果未知"清掉 —— 臂可能仍在走旧轨迹。"""
    class StubArm:
        n = 7

        def movej(self, q, speed=1.0):
            raise RuntimeError("接管被拒")

        def close(self):
            pass

    s = Session()
    arm = StubArm()
    try:
        with s._lock:
            s._arm = arm
            s._status = "connected"
            s._state = SimpleNamespace(q=[0.0] * 7, cart_busy=False)
            s._mark_motion_unknown_locked()
        with pytest.raises(RuntimeError):
            s.execute("movej", {"q": Q7, "supersede": True})
        assert s.motion_in_flight() is True
        with s._lock:
            assert s._motion_unknown is True
    finally:
        s.close()


def test_disconnect_during_a_timed_out_motion_leaves_no_stuck_motion_flag(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """`disconnect()` 清掉 unknown 后, 迟到返回的超时命令不许把它标回去。"""
    arm = fake_session._arm
    entered = threading.Event()
    release = threading.Event()

    def fake_movej(q, speed=1.0):
        entered.set()
        release.wait(5.0)
        raise litearm.MotionTimeoutError("未到位")

    monkeypatch.setattr(arm, "movej", fake_movej)
    errors: list[BaseException] = []

    def run() -> None:
        try:
            fake_session.execute("movej", {"q": Q7})
        except BaseException as e:  # noqa: BLE001
            errors.append(e)

    th = threading.Thread(target=run)
    th.start()
    try:
        assert entered.wait(5.0), "movej 没跑起来 —— 用例前提不成立"
        assert fake_session.disconnect() is True
        assert fake_session.motion_in_flight() is False
    finally:
        release.set()
        th.join(5.0)
    assert not th.is_alive()
    assert len(errors) == 1 and isinstance(errors[0], litearm.MotionTimeoutError)
    assert fake_session.motion_in_flight() is False
    assert fake_session.arm_info()["status"] == "disconnected"


def test_superseding_movej_is_accepted_while_a_motion_is_in_flight(
        fake_session: Session) -> None:
    """带 `supersede` 的 movej 是接管, 不是"第二条运动" —— 它不该被互斥拒掉。"""
    arm = fake_session._arm
    seen: list[float] = []

    def fake_movej(q, speed=1.0):
        seen.append(speed)

    arm.movej = fake_movej  # type: ignore[method-assign]
    fake_session._motion_count = 1
    try:
        # 普通 movej 仍被拒。
        with pytest.raises(MotionBusyError):
            fake_session.execute("movej", {"q": Q7})
        # 显式接管放行。
        fake_session.execute("movej", {"q": Q7, "speed": 0.4, "supersede": True})
        assert seen == [0.4]
    finally:
        fake_session._motion_count = 0


def test_superseding_movej_is_not_queued_behind_the_command_executor(
        fake_session: Session) -> None:
    """接管命令走自己的通道, 不排在 `_executor` 上阻塞的普通命令后面。

    ⚠ SDK 的正向运动锁 (`_motion_serial`) 仍会把在途 movej 与新 movej 串行 ——
    那是 SDK 自己的约束 (见 latest-wins 合并用例); 这里钉的是 daemon 不会让接管
    命令去 `_executor` 后面排队。
    """
    arm = fake_session._arm
    started = threading.Event()
    released = threading.Event()
    took_over = threading.Event()

    def slow_payload(*_a, **_k):
        started.set()
        released.wait(2.0)

    def fake_movej(q, speed=1.0):
        took_over.set()

    arm.set_payload = slow_payload  # type: ignore[method-assign]
    arm.movej = fake_movej  # type: ignore[method-assign]
    blocker = threading.Thread(
        target=lambda: fake_session.execute("set_payload", {"mass": 1.0}))
    blocker.start()
    try:
        assert started.wait(2.0), "普通命令没占住 _executor —— 用例前提不成立"
        t0 = time.monotonic()
        fake_session.execute("movej", {"q": Q7, "speed": 0.4, "supersede": True})
        takeover_dt = time.monotonic() - t0
        assert took_over.is_set()
        assert takeover_dt < 0.3, f"接管 movej 排在了普通命令后面 ({takeover_dt:.3f}s)"
    finally:
        released.set()
        blocker.join()


def test_latest_wins_executor_replaces_a_pending_job() -> None:
    """排队中的接管命令只保留最新一条 —— 旧的那条立刻判 superseded。

    #281 的 50s 延迟来自 FIFO: 8 条并发 span 里只有 2 条在跑, 其余在等前面
    那条 15s 超时。接管是**目标**语义, 排队中的旧目标没有执行价值。
    """
    executor = _LatestWinsExecutor("test-latest-wins")
    started = threading.Event()
    release = threading.Event()
    calls: list[str] = []

    def first() -> str:
        calls.append("first")
        started.set()
        assert release.wait(5.0)
        return "first"

    a = executor.submit(first)
    assert started.wait(5.0)
    b = executor.submit(lambda: calls.append("second") or "second")
    assert executor.pending is True
    c = executor.submit(lambda: calls.append("third") or "third")

    with pytest.raises(litearm.MotionSupersededError):
        b.result(timeout=1.0)

    release.set()
    assert a.result(timeout=2.0) == "first"
    assert c.result(timeout=2.0) == "third"
    assert calls == ["first", "third"]
    executor.shutdown(wait=True)


def test_latest_wins_executor_rejects_an_older_sequence() -> None:
    """新旧按准入序号判定: 更旧的目标晚到 submit() 也必须被丢弃。

    准入锁与 `submit()` 不在同一个临界区, 旧目标可能比新目标更晚交进来;
    若按到达顺序, 它会把排队中的新目标顶掉甚至在其后执行 (PR #283 review)。
    """
    executor = _LatestWinsExecutor("test-latest-wins-seq")
    started = threading.Event()
    release = threading.Event()
    calls: list[str] = []

    def first() -> str:
        calls.append("first")
        started.set()
        assert release.wait(5.0)
        return "first"

    a = executor.submit(first, seq=1)
    assert started.wait(5.0)
    newer = executor.submit(lambda: calls.append("newer") or "newer", seq=3)
    assert executor.pending is True
    # 序号 2 比已接受的 3 旧: 即使更晚 submit(), 也立刻判 superseded,
    # 不能顶掉排队中的 newer。
    older = executor.submit(lambda: calls.append("older") or "older", seq=2)
    with pytest.raises(litearm.MotionSupersededError):
        older.result(timeout=1.0)
    assert executor.pending is True

    release.set()
    assert a.result(timeout=2.0) == "first"
    assert newer.result(timeout=2.0) == "newer"
    assert calls == ["first", "newer"]
    executor.shutdown(wait=True)


def test_superseding_movejs_order_comes_from_admission_not_submit(
        fake_session: Session) -> None:
    """准入序号决定接管顺序: 先过审的旧目标晚到 submit() 也会被丢弃。"""
    arm = fake_session._arm
    executor = fake_session._supersede_executor
    original_submit = executor.submit
    first_admitted = threading.Event()
    second_submitted = threading.Event()
    ran: list[float] = []
    failures: dict[str, BaseException] = {}
    submit_lock = threading.Lock()
    submit_calls = 0

    def fake_movej(_q, speed=1.0):
        ran.append(speed)

    def delayed_submit(fn, *args, **kwargs):
        nonlocal submit_calls
        with submit_lock:
            submit_calls += 1
            mine = submit_calls
        if mine == 1:
            # 旧目标先拿到准入序号, 但在锁外被调度拖住, 晚于新目标 submit()。
            first_admitted.set()
            assert second_submitted.wait(5.0)
            return original_submit(fn, *args, **kwargs)
        fut = original_submit(fn, *args, **kwargs)
        second_submitted.set()
        return fut

    def run(name: str, speed: float) -> None:
        try:
            fake_session.execute("movej", {"q": Q7, "speed": speed,
                                           "supersede": True})
        except BaseException as exc:  # noqa: BLE001 - 用例要断言异常类型
            failures[name] = exc

    arm.movej = fake_movej  # type: ignore[method-assign]
    executor.submit = delayed_submit  # type: ignore[method-assign]
    try:
        first = threading.Thread(target=run, args=("first", 0.3))
        first.start()
        assert first_admitted.wait(5.0), "旧目标没有拿到准入 —— 用例前提不成立"
        second = threading.Thread(target=run, args=("second", 0.4))
        second.start()
        first.join(5.0)
        second.join(5.0)
    finally:
        executor.submit = original_submit  # type: ignore[method-assign]
    assert not first.is_alive() and not second.is_alive()
    assert isinstance(failures.get("first"), litearm.MotionSupersededError)
    assert "second" not in failures
    # 按 submit() 到达顺序, 0.3 会顶掉 0.4; 按准入序号, 只有 0.4 下发。
    assert ran == [0.4]
    assert fake_session.motion_in_flight() is False


def test_latest_wins_executor_drops_pending_jobs_on_shutdown() -> None:
    executor = _LatestWinsExecutor("test-latest-wins-close")
    started = threading.Event()
    release = threading.Event()

    def first() -> str:
        started.set()
        assert release.wait(5.0)
        return "first"

    a = executor.submit(first)
    assert started.wait(5.0)
    b = executor.submit(lambda: "second")

    executor.shutdown(wait=False)
    with pytest.raises(litearm.MotionSupersededError):
        b.result(timeout=1.0)

    release.set()
    assert a.result(timeout=2.0) == "first"


def test_superseding_movejs_keep_only_the_latest_queued(
        fake_session: Session) -> None:
    """连发三条接管 movej: 中间那条在排队时被替换, 只有第一条和最后一条下发。"""
    arm = fake_session._arm
    started = threading.Event()
    release = threading.Event()
    second_done = threading.Event()
    ran: list[float] = []
    failures: list[BaseException] = []

    def fake_movej(_q, speed=1.0):
        ran.append(speed)
        if len(ran) == 1:
            started.set()
            assert release.wait(5.0)

    def run(speed: float) -> None:
        try:
            fake_session.execute("movej", {"q": Q7, "speed": speed,
                                           "supersede": True})
        except BaseException as exc:  # noqa: BLE001 - 用例要断言异常类型
            failures.append(exc)
        finally:
            if speed == 0.4:
                second_done.set()

    arm.movej = fake_movej  # type: ignore[method-assign]
    first = threading.Thread(target=run, args=(0.3,))
    first.start()
    try:
        assert started.wait(5.0), "第一条接管 movej 没跑起来 —— 用例前提不成立"
        second = threading.Thread(target=run, args=(0.4,))
        second.start()
        assert _wait(lambda: fake_session._supersede_executor.pending, 2.0), \
            "第二条没有排进接管执行器"
        third = threading.Thread(target=run, args=(0.5,))
        third.start()
        assert second_done.wait(2.0), "被替换的第二条没有立刻落地"
        assert len(failures) == 1
        assert isinstance(failures[0], litearm.MotionSupersededError)
    finally:
        release.set()
    first.join(5.0)
    second.join(5.0)
    third.join(5.0)
    assert not first.is_alive() and not second.is_alive() and not third.is_alive()
    # FIFO 会跑 0.4; 最新目标胜出只跑 0.3 和 0.5。
    assert ran == [0.3, 0.5]
    assert fake_session.motion_in_flight() is False


def test_stop_jog_is_not_queued_behind_the_command_executor(
        fake_session: Session) -> None:
    """`stop_jog` 走接管通道, 不排在 `_executor` 上阻塞的普通命令后面。"""
    assert _wait(lambda: fake_session.state() is not None)
    arm = fake_session._arm
    started = threading.Event()
    released = threading.Event()
    stop_called = threading.Event()

    def slow_payload(*_a, **_k):
        started.set()
        released.wait(2.0)

    def fake_movej(q, speed=1.0):
        stop_called.set()

    arm.set_payload = slow_payload  # type: ignore[method-assign]
    arm.movej = fake_movej  # type: ignore[method-assign]
    blocker = threading.Thread(
        target=lambda: fake_session.execute("set_payload", {"mass": 1.0}))
    blocker.start()
    try:
        assert started.wait(2.0), "普通命令没占住 _executor —— 用例前提不成立"
        t0 = time.monotonic()
        fake_session.execute("stop_jog", {"speed": 0.3})
        stop_dt = time.monotonic() - t0
        assert stop_called.is_set()
        assert stop_dt < 0.3, f"stop_jog 排在了普通命令后面 ({stop_dt:.3f}s)"
    finally:
        released.set()
        blocker.join()


def test_stop_jog_samples_its_target_after_the_in_flight_motion_finishes(
        fake_session: Session) -> None:
    """在途 movej 持 SDK 运动锁时, stop_jog 必须等锁后再采样 q, 不能回弹到旧姿态。"""
    assert _wait(lambda: fake_session.state() is not None)
    arm = fake_session._arm
    fake_session._stop_polling()  # 冻结轮询, 由用例精确控制 _state 的更新时刻
    started = threading.Event()
    release = threading.Event()
    seen: list[list[float]] = []

    def fake_movej(q, speed=1.0):
        if threading.current_thread().name.startswith("litearm-cmd"):
            started.set()
            release.wait(2.0)
            with fake_session._lock:
                fake_session._state = SimpleNamespace(
                    q=[0.4] + [0.0] * 6, cart_busy=False)
            return
        seen.append(list(q))

    arm.movej = fake_movej  # type: ignore[method-assign]
    mover = threading.Thread(
        target=lambda: fake_session.execute("movej", {"q": Q7, "speed": 0.3}))
    mover.start()
    stopper: Optional[threading.Thread] = None
    try:
        assert started.wait(2.0), "movej 没跑起来 —— 用例前提不成立"
        with fake_session._lock:
            fake_session._state = SimpleNamespace(
                q=[0.05] + [0.0] * 6, cart_busy=False)
        stopper = threading.Thread(
            target=lambda: fake_session.execute("stop_jog", {"speed": 0.25}))
        stopper.start()
        time.sleep(0.1)
        assert seen == [], "stop_jog 在拿到运动锁之前就采样了旧 q"
        release.set()
        stopper.join(3.0)
        mover.join(3.0)
        assert seen, "stop_jog 没有下发停止目标"
        assert seen[0][0] == pytest.approx(0.4), seen
    finally:
        release.set()
        mover.join(3.0)
        if stopper is not None:
            stopper.join(3.0)


def test_supersede_movej_coalesces_pending_targets_to_the_latest(
        fake_session: Session) -> None:
    """在途时只保留最新目标：被顶掉的旧目标不发到 SDK, 落地后只发最新一条。"""
    arm = fake_session._arm
    first_started = threading.Event()
    release_first = threading.Event()
    seen: list[float] = []

    def fake_movej(q, speed=1.0):
        seen.append(float(q[0]))
        if float(q[0]) == 0.1:
            first_started.set()
            release_first.wait(3.0)

    arm.movej = fake_movej  # type: ignore[method-assign]
    results: dict[str, object] = {}

    def run(tag: str, target: float) -> None:
        try:
            fake_session.execute("movej", {
                "q": [target] + [0.0] * 6, "speed": 0.3, "supersede": True,
            })
            results[tag] = "ok"
        except BaseException as e:  # noqa: BLE001
            results[tag] = e

    first = threading.Thread(target=run, args=("first", 0.1))
    first.start()
    try:
        assert first_started.wait(2.0), "第一条接管没跑起来"
        second = threading.Thread(target=run, args=("second", 0.2))
        second.start()
        assert _wait(lambda: fake_session._supersede_executor.pending), \
            "第二条没进入待发槽"
        third = threading.Thread(target=run, args=("third", 0.3))
        third.start()
        assert _wait(lambda: isinstance(results.get("second"), BaseException)), \
            "第三条没有顶替第二条"
        assert isinstance(results["second"], litearm.MotionSupersededError)
        assert "third" not in results, "最新的第三条不该被顶掉"
        assert seen == [0.1], f"在途期间不该把旧目标发给 SDK: {seen}"
        release_first.set()
        first.join(3.0)
        third.join(3.0)
        assert results.get("first") == "ok"
        assert results.get("third") == "ok"
        assert seen == [0.1, 0.3], f"应只执行在途一条 + 最新目标, 实际 {seen}"
        assert fake_session.motion_in_flight() is False
    finally:
        release_first.set()
        first.join(3.0)


def test_stale_supersede_timeout_does_not_mark_motion_unknown(
        fake_session: Session) -> None:
    """被更新接管顶掉的旧命令超时, 不能把新命令仍在执行的会话标成结果未知。"""
    arm = fake_session._arm
    first_started = threading.Event()
    release_first = threading.Event()
    second_started = threading.Event()
    release_second = threading.Event()

    def fake_movej(q, speed=1.0):
        if float(q[0]) == 0.1:
            first_started.set()
            release_first.wait(3.0)
            raise litearm.MotionTimeoutError("旧目标未到位")
        second_started.set()
        release_second.wait(3.0)

    arm.movej = fake_movej  # type: ignore[method-assign]
    errors: dict[str, BaseException] = {}

    def run(tag: str, target: float) -> None:
        try:
            fake_session.execute("movej", {
                "q": [target] + [0.0] * 6, "speed": 0.3, "supersede": True,
            })
        except BaseException as e:  # noqa: BLE001
            errors[tag] = e

    first = threading.Thread(target=run, args=("first", 0.1))
    first.start()
    second = threading.Thread(target=run, args=("second", 0.3))
    try:
        assert first_started.wait(2.0)
        second.start()
        assert _wait(lambda: fake_session._supersede_executor.pending)
        release_first.set()
        first.join(3.0)
        assert isinstance(errors.get("first"), litearm.MotionTimeoutError)
        assert second_started.wait(2.0)
        assert fake_session.motion_in_flight() is True
        with fake_session._lock:
            assert fake_session._motion_unknown is False
        release_second.set()
        second.join(3.0)
        assert "second" not in errors
        assert fake_session.motion_in_flight() is False
    finally:
        release_first.set()
        release_second.set()
        first.join(3.0)
        second.join(3.0)


def test_joint_move_timeout_s_covers_folded_home_and_keeps_default() -> None:
    """10% 回零从 J4=-3.06 出发约 17.5s, 预算必须按行程抬高且不低于默认值。"""
    folded = [0.099, -1.716, 0, -3.06, -0.081, -0.21, -0.03]
    budget = joint_move_timeout_s(15.0, [0.0] * 7, folded, 0.1)
    assert budget == pytest.approx(3.06 / (0.1 * 1.75) + 5.0)
    assert budget > 17.5
    # 小行程 / 高速时保留 SDK 默认 15s。
    assert joint_move_timeout_s(15.0, [0.1] + [0.0] * 6, [0.0] * 7, 1.0) == 15.0
    # 速度为 0 不抬高预算 (交给 SDK 自己校验/等待)。
    assert joint_move_timeout_s(15.0, [1.0] + [0.0] * 6, [0.0] * 7, 0.0) == 15.0


@pytest.mark.parametrize("method", ["movej", "movej_sync"])
def test_joint_motion_raises_sdk_wait_budget_and_restores_it(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch,
        method: str) -> None:
    """低速大行程的 `movej`/`movej_sync` 临时抬高 `arm.move_timeout`, 返回后恢复。"""
    arm = fake_session._arm
    monkeypatch.setattr(arm, "move_timeout", 15.0)
    with fake_session._lock:
        fake_session._state = SimpleNamespace(q=[0.0] * 7, cart_busy=False)
    seen: dict = {}

    def fake_move(q, speed=1.0):
        seen["timeout"] = arm.move_timeout
        return None

    monkeypatch.setattr(arm, method, fake_move)
    fake_session.execute(method, {"q": [-3.0] + [0.0] * 6, "speed": 0.1})
    assert seen["timeout"] == pytest.approx(3.0 / (0.1 * 1.75) + 5.0)
    assert arm.move_timeout == 15.0


def test_stop_jog_is_exempt_from_the_motion_mutex(
        fake_session: Session) -> None:
    """在途运动时 `stop_jog` 仍要过准入 —— 它不是"第二条运动", 是接管。"""
    assert _wait(lambda: fake_session.state() is not None)
    arm = fake_session._arm
    seen: dict = {}

    def fake_movej(q, speed=1.0):
        seen["q"] = list(q)
        seen["speed"] = speed

    arm.movej = fake_movej  # type: ignore[method-assign]
    fake_session._motion_count = 1
    try:
        fake_session.execute("stop_jog", {"speed": 0.25})
        assert seen["speed"] == 0.25
        assert len(seen["q"]) == 7
    finally:
        fake_session._motion_count = 0


def test_stop_jog_defaults_to_a_calm_speed(fake_session: Session) -> None:
    """没给速度时用 0.5, 不用 `_speed()` 的默认 1.0 猛停。"""
    assert _wait(lambda: fake_session.state() is not None)
    arm = fake_session._arm
    seen: dict = {}

    def fake_movej(q, speed=1.0):
        seen["speed"] = speed

    arm.movej = fake_movej  # type: ignore[method-assign]
    fake_session.execute("stop_jog", {})
    assert seen["speed"] == 0.5


def test_takeover_commands_set_is_exactly_stop_jog_and_trajectory_stops() -> None:
    """哨兵: 接管通道只收点动/回放/录制停止, 不许把普通运动塞进来。"""
    assert TAKEOVER_COMMANDS == frozenset(
        {"stop_jog", "trajectory_stop", "trajectory_record_stop",
         "joint_jog_stop"})
    assert "trajectory_stop" not in MOTION_COMMANDS
    assert "trajectory_record_stop" not in MOTION_COMMANDS
    assert "joint_jog_stop" not in MOTION_COMMANDS


def test_read_commands_set_is_exactly_get_tcp() -> None:
    """哨兵: 并行的只读通道只收 `get_tcp`, 不许顺手扩成配置读取。"""
    assert READ_COMMANDS == frozenset({"get_tcp"})
    assert READBACK_COMMANDS == frozenset({"tuning_snapshot"})
    assert READBACK_COMMANDS <= PARAM_MODEL_COMMANDS


def test_energy_down_set_is_exactly_estop_and_disable() -> None:
    """哨兵: 这条并行通道只收安全动作, 不许顺手把别的命令塞进来。

    ⚠ `zero_g_stop` 虽然也降能量, 但它会改写会话自己的零重力记录, 与状态轮询共享
    状态, 故**不**走并行通道 —— 加进来会让状态串出现竞态。
    """
    assert ENERGY_DOWN_COMMANDS == frozenset({"estop", "disable"})


def test_motion_commands_set_is_exactly_the_motion_entries() -> None:
    assert MOTION_COMMANDS == frozenset({
        "home", "movej", "movej_sync", "movel", "move_path",
        "trajectory_replay", "joint_jog_start",
    })


def test_motion_flag_returns_to_false_after_a_real_fake_move(
        fake_session: Session) -> None:
    fake_session.execute("enable", {})
    fake_session.execute("movej", {"q": Q7, "speed": 0.3})
    assert fake_session.motion_in_flight() is False


def test_movej_sync_dispatches_to_the_sdk(fake_session: Session) -> None:
    """`movej_sync` must reach `Arm.movej_sync`, not fall through to `movej`."""
    fake_session.execute("enable", {})
    fake_session.execute("movej_sync", {"q": Q7, "speed": 0.3})
    assert _wait(lambda: (fake_session.state() or {}).get("q", [None])[0]
                 == pytest.approx(0.1, abs=1e-3)), fake_session.state()
    assert fake_session.motion_in_flight() is False


def test_move_path_dispatches_to_the_sdk(fake_session: Session) -> None:
    """`move_path` must reach `Arm.move_path` and return its CartPlan summary."""
    fake_session.execute("enable", {})
    result = fake_session.execute("move_path", {
        "poses": [POSE, [0.31, 0.0, 0.40, 3.1416, 0.0, 0.0]], "speed": 0.3,
    })
    assert result is not None
    assert fake_session.motion_in_flight() is False


@pytest.mark.parametrize("poses", [
    [],
    [POSE[:3]],
    [[0.1, 0.2, 0.3, 0.0, 0.0, "x"]],
    [POSE] * 33,
])
def test_move_path_rejects_bad_pose_lists(fake_session: Session, poses: list) -> None:
    with pytest.raises(ValueError):
        fake_session.execute("move_path", {"poses": poses})


def test_move_path_accepts_32_waypoints_and_rejects_33(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """固件 `CART_MAX_GOAL = 32`: 32 个路点放行, 第 33 个在本地就拒。"""
    arm = fake_session._arm
    seen: list[int] = []

    def fake_move_path(poses, speed=1.0):
        seen.append(len(poses))
        return None

    monkeypatch.setattr(arm, "move_path", fake_move_path)
    fake_session.execute("move_path", {"poses": [POSE] * 32})
    assert seen == [32]
    with pytest.raises(ValueError, match="32"):
        fake_session.execute("move_path", {"poses": [POSE] * 33})
    assert seen == [32]


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf"), 1e39])
def test_movel_rejects_non_finite_or_overflowing_pose_values(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch, bad: float) -> None:
    """原始 WS 能塞进 NaN/Infinity/1e39 —— 必须在 BEGIN/打包之前拒掉。"""
    arm = fake_session._arm

    def fail(*_a, **_k):
        raise AssertionError("非法位姿不该下发到 SDK")

    monkeypatch.setattr(arm, "move_l", fail)
    pose = list(POSE)
    pose[0] = bad
    with pytest.raises(ValueError) as exc:
        fake_session.execute("movel", {"pose": pose})
    msg = str(exc.value)
    assert "有限" in msg or "float32" in msg, msg


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf"), 1e39])
def test_move_path_rejects_non_finite_or_overflowing_pose_values(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch, bad: float) -> None:
    arm = fake_session._arm

    def fail(*_a, **_k):
        raise AssertionError("非法路点不该下发到 SDK")

    monkeypatch.setattr(arm, "move_path", fail)
    bad_pose = list(POSE)
    bad_pose[2] = bad
    with pytest.raises(ValueError) as exc:
        fake_session.execute("move_path", {"poses": [POSE, bad_pose]})
    msg = str(exc.value)
    assert "poses[1]" in msg, msg
    assert "有限" in msg or "float32" in msg, msg


def test_superseding_movej_sync_is_accepted_while_a_motion_is_in_flight(
        fake_session: Session) -> None:
    """Ready Pose sends `movej_sync` with supersede; it must not be refused as busy."""
    arm = fake_session._arm
    seen: list[float] = []

    def fake_movej_sync(q, speed=1.0):
        seen.append(speed)

    arm.movej_sync = fake_movej_sync  # type: ignore[method-assign]
    fake_session._motion_count = 1
    try:
        with pytest.raises(MotionBusyError):
            fake_session.execute("movej_sync", {"q": Q7})
        fake_session.execute("movej_sync", {
            "q": Q7, "speed": 0.4, "supersede": True,
        })
        assert seen == [0.4]
    finally:
        fake_session._motion_count = 0


# ------------------------------------------------------------------ 参数校验

@pytest.mark.parametrize("params", [
    {},                                     # 缺 q
    {"q": []},                              # 空
    {"q": [0.1, "x"]},                      # 非数值
    {"q": 1.0},                             # 不是数组
])
def test_movej_rejects_bad_joint_vectors(fake_session: Session, params: dict) -> None:
    with pytest.raises(ValueError):
        fake_session.execute("movej", params)


@pytest.mark.parametrize("pose", [
    [0.1, 0.2, 0.3],                        # 只有 3 个
    POSE + [0.0],                           # 7 个
    [0.1, 0.2, 0.3, 0.0, 0.0, "x"],         # 非数值
])
def test_movel_requires_a_six_tuple_pose(fake_session: Session, pose: list) -> None:
    with pytest.raises(ValueError):
        fake_session.execute("movel", {"pose": pose})


@pytest.mark.parametrize("percent", [-1, 101, 1.5, True, "50"])
def test_set_speed_requires_integer_percent(fake_session: Session,
                                            percent: object) -> None:
    with pytest.raises(ValueError):
        fake_session.execute("set_speed", {"percent": percent})


@pytest.mark.parametrize("speed", [-0.1, 1.5])
def test_move_speed_must_be_a_trajectory_ratio(fake_session: Session,
                                               speed: float) -> None:
    with pytest.raises(ValueError):
        fake_session.execute("movej", {"q": Q7, "speed": speed})


# ------------------------------------------------------------------ 假模式全流程

def test_fake_end_to_end_flow(fake_session: Session) -> None:
    """连接 → 使能 → 关节运动 → 状态 → 调速 → 回零 → 急停 → 断开。"""
    fake_session.execute("enable", {})

    fake_session.execute("movej", {"q": Q7, "speed": 0.3})
    # ⚠ `state()` 读的是 **50Hz 轮询线程的缓存帧**, 而 `execute("movej")` 返回的是 SDK
    # 自己的收尾帧 —— 两者之间有一个最多一拍 (20ms) 的窗口。直接断言 `state()["q"]`
    # 会读到时**运动前**的那一帧: 实测 40 次单跑里红 13 次 (整套用例并行时更容易红),
    # 而这条用例又挂在必需的 `test` 检查里。故等推送追上, 而不是削弱断言。
    assert _wait(lambda: (fake_session.state() or {}).get("q", [None])[0]
                 == pytest.approx(0.1, abs=1e-3)), f"状态没跟上运动: {fake_session.state()}"
    state = fake_session.state()
    assert state is not None
    assert state["q"][0] == pytest.approx(0.1, abs=1e-3)
    assert state["state"] in {"ready", "moving", "disabled", "zero_gravity", "fault"}

    tcp = fake_session.execute("get_tcp", {})
    assert tcp is not None and len(tcp) == 6

    fake_session.execute("set_speed", {"percent": 50})

    fake_session.execute("home", {})
    assert fake_session.execute("estop", {}) is None
    fake_session.execute("clear_faults", {})
    assert fake_session.execute("disable", {}) is None

    assert fake_session.disconnect() is True


# ------------------------------------------------------------------ home 等待时长

def test_home_timeout_is_travel_based_and_bounded() -> None:
    """回零等待按 `max|q| / 0.10 rad/s + 余量` 算，不能固定 15s。

    现场日志：16:08:20 点回零，16:08:35 报 `未到位, 超时 15.0s`，而臂其实
    还在走。固定 15s 只够 1.5 rad，折叠姿态回零必然误报。
    """
    assert home_timeout_s(None) == HOME_TIMEOUT_MIN_S
    # 1.5 rad / 0.10 + 5s 余量 = 20s
    assert home_timeout_s(SimpleNamespace(q=[0.1, -1.5])) == pytest.approx(20.0)
    # 上限：10 rad / 0.10 + 5s = 105s ⇒ 夹到 60s
    assert home_timeout_s(SimpleNamespace(q=[10.0])) == HOME_TIMEOUT_MAX_S


def test_home_passes_the_travel_based_timeout_to_the_sdk(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """`_run_command` 必须把当前姿态算出的 timeout 传给 `Arm.home`。"""
    fake_session.execute("enable", {})
    fake_session.execute("movej", {
        "q": [0.0, -1.5, 0.0, 0.0, 0.0, 0.0, 0.0], "speed": 0.5,
    })
    assert _wait(lambda: (fake_session.state() or {}).get(
        "q", [None] * 7)[1] == pytest.approx(-1.5, abs=1e-3)), fake_session.state()

    arm = fake_session._arm
    seen: dict = {}

    def fake_home(*, timeout=None):
        seen["timeout"] = timeout
        return arm.get_state().value

    monkeypatch.setattr(arm, "home", fake_home)
    fake_session.execute("home", {})
    assert seen["timeout"] == pytest.approx(20.0)


def test_zero_gravity_start_stop_marks_the_state(fake_session: Session) -> None:
    fake_session.execute("enable", {})
    fake_session.execute("zero_g_start", {})
    assert _wait(lambda: (fake_session.state() or {}).get("state") == "zero_gravity")
    fake_session.execute("zero_g_stop", {})
    assert _wait(lambda: (fake_session.state() or {}).get("state") != "zero_gravity")


def test_zero_gravity_state_asks_the_sdks_public_flag(fake_session: Session,
                                                      monkeypatch) -> None:
    """"零重力中吗"只问 SDK 的公开属性 (`Arm.zero_g_active`)。

    这一条是那份"由 `tests/test_session_fake.py` 钉住"的注释欠下的债: 那条用例从来没有
    存在过, 而当时的实现读的是 SDK 的私有 `_zg_thread`。私有名改了, 读取会静默变成
    `None` → "不在零重力里", 与事实相反且只持续半个窗口。

    注入公开属性是唯一能证明"问的是 SDK"的判据: 私有名再改也不影响它, 而如果有人换回
    私有读法, 这条会红。
    """
    monkeypatch.setattr(type(fake_session._arm), "zero_g_active",
                        property(lambda self: True))
    fake_session._zero_g_since = None          # 只留 SDK 那一条判据
    with fake_session._lock:
        assert fake_session._zero_g_active_locked() is True


def test_zero_gravity_ends_when_the_sdk_says_it_ended(fake_session: Session) -> None:
    """保活断了 (SDK 那边置假) ⇒ 就算会话自己的 0.5s 窗口还没过, 也必须如实报假。"""
    fake_session.execute("zero_g_start", {})
    fake_session._zero_g_since = None
    with fake_session._lock:
        assert fake_session._zero_g_active_locked() is True

    fake_session.execute("zero_g_stop", {})
    with fake_session._lock:
        assert fake_session._zero_g_active_locked() is False


@pytest.mark.parametrize("method", ["disable", "estop"])
def test_energy_down_stops_zero_gravity_keepalive(
        fake_session: Session, method: str) -> None:
    """失能/急停必须停 SDK 零重力保活并清会话记录, 否则后续命令被守卫拦住 (#324)。"""
    fake_session.execute("enable", {})
    fake_session.execute("zero_g_start", {})
    assert _wait(lambda: (fake_session.state() or {}).get("state") == "zero_gravity")
    arm = fake_session._arm

    fake_session.execute(method, {})

    assert arm.zero_g_active is False
    assert fake_session._zero_g_since is None
    assert _wait(lambda: (fake_session.state() or {}).get("state") != "zero_gravity")

    # 固件已离开零重力 ⇒ 后续 enable 不能再被 SDK 的 ZeroGActiveError 拦住。
    assert fake_session.execute("enable", {}) is None
    assert _wait(lambda: (fake_session.state() or {}).get("state") != "zero_gravity")


def test_energy_down_cleanup_failure_does_not_mask_disable(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """zero_g_stop 抛错时 disable 仍须成功、降能量帧已发、会话零重力记录已清。"""
    fake_session.execute("enable", {})
    fake_session.execute("zero_g_start", {})
    assert _wait(lambda: (fake_session.state() or {}).get("state") == "zero_gravity")
    arm = fake_session._arm
    calls: list[str] = []
    real_disable = arm.disable
    real_stop = arm.zero_g_stop

    def recording_disable() -> None:
        calls.append("disable")
        real_disable()

    def failing_stop(*args, **kwargs) -> None:
        real_stop(*args, **kwargs)   # SDK 真实报错路径同样先清 active 再抛
        raise RuntimeError("零重力退出帧发送失败")

    monkeypatch.setattr(arm, "disable", recording_disable)
    monkeypatch.setattr(arm, "zero_g_stop", failing_stop)

    assert fake_session.execute("disable", {}) is None

    assert calls == ["disable"]
    assert arm.zero_g_active is False
    assert fake_session._zero_g_since is None
    assert (fake_session.state() or {}).get("state") != "zero_gravity"


# ------------------------------------------------------------------ 状态推送

def test_state_push_rate_feeds_the_3d_preview() -> None:
    """哨兵: 推送默认间隔必须快到能撑起 3D 预览。

    ⚠ 这条**不是**形式主义。旧客户端给 3D 预览单独留了一条直读 SDK 缓存的 60Hz 快通道;
    换成 daemon 推送之后, 把默认值定成 10Hz 就是**肉眼可见的卡顿**, 而"状态与 3D 实时
    刷新"是这一版的明确目标。改动这个常量会红, 逼人先想清楚 3D 那条订阅靠什么喂。
    """
    from litearm_studio_daemon.session import STATE_PUSH_INTERVAL_S

    assert STATE_PUSH_INTERVAL_S <= 1 / 30, (
        f"默认推送间隔 {STATE_PUSH_INTERVAL_S}s 太慢, 3D 预览会卡"
        f" (旧客户端给 3D 的是一条 60Hz 快通道)")


def test_state_push_reaches_the_configured_cadence() -> None:
    """实际推送频率必须接近配置值 —— Windows 的定时器粒度回归会在这里红。

    ⚠ 这条测的是**实际 loop 频率**, 不是常量。Windows 上等待对象 (Event/Condition)
    的粒度是系统 tick(默认 15.6ms), 20ms 的 wait 会被抬到 ~31ms ⇒ 50Hz 掉成 ~33Hz。
    更早的版本用 `Event.wait` 补睡时, 只看常量的用例完全抓不到这个回归。

    阈值取 40Hz: Linux 假会话实测 ~50Hz, 留 20% 余量; 33Hz 必红。
    """
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.02,
                reconnect=False)
    work: list[float] = []
    orig_poll_once = s._poll_once

    def timed_poll_once(now: float):
        t0 = time.perf_counter()
        try:
            return orig_poll_once(now)
        finally:
            work.append(time.perf_counter() - t0)

    s._poll_once = timed_poll_once  # type: ignore[method-assign]
    assert s.connect() is True
    try:
        assert _wait(lambda: s.connected), f"假会话没连上: {s.arm_info()}"
        stamps: list[float] = []
        s.add_listener(
            lambda ev: stamps.append(time.perf_counter())
            if ev.get("t") == "state" else None)
        time.sleep(2.0)
        hz = len(stamps) / 2.0
        intervals = [b - a for a, b in zip(stamps, stamps[1:])]
        median_interval = statistics.median(intervals) if intervals else 0.0
        median_work = statistics.median(work) if work else 0.0
        assert hz >= 40.0, (
            f"状态推送只有 {hz:.1f}Hz (期望 ~50Hz) —— "
            f"median interval {median_interval * 1000:.1f}ms, "
            f"median poll work {median_work * 1000:.2f}ms, "
            f"sleep(20ms) {_median_sleep(0.02) * 1000:.1f}ms, "
            f"sleep(5ms) {_median_sleep(0.005) * 1000:.1f}ms")
    finally:
        s.close()


def test_state_is_pushed_to_listeners(fake_session: Session) -> None:
    seen: list[dict] = []
    fake_session.add_listener(lambda ev: seen.append(ev))
    assert _wait(lambda: any(e.get("t") == "state" for e in seen)), \
        "50Hz 轮询应至少推出一帧状态"


def test_a_broken_listener_does_not_kill_the_poll_thread(fake_session: Session) -> None:
    def boom(_ev: dict) -> None:
        raise RuntimeError("监听器炸了")

    fake_session.add_listener(boom)
    good: list[dict] = []
    fake_session.add_listener(lambda ev: good.append(ev))
    assert _wait(lambda: any(e.get("t") == "state" for e in good)), \
        "前一个监听器抛异常后, 后面的监听器仍应收到帧"


def test_state_dict_has_the_contracted_keys(fake_session: Session) -> None:
    assert _wait(lambda: fake_session.state() is not None)
    doc: Optional[dict] = fake_session.state()
    assert doc is not None
    for key in ("q", "dq", "tau", "errs", "temps", "fault", "state",
                "mode", "modeName", "flags", "enabled", "cartBusy", "faulted",
                "faultDetailAvailable", "faultReasons", "dropHoldReason"):
        assert key in doc, f"状态帧缺字段 {key}"


# ------------------------------------------------- 故障详情 0x51 (issue #348)

def test_fault_detail_is_queried_once_per_latch(fake_session: Session) -> None:
    tr = fake_session._arm._tr
    tr.fault_detail_available = True
    tr.joint_fault = 0b1000
    tr.fault_detail = (12345, 0x05, [0, 0, 0, 1, 0, 0, 0], 1)
    assert _wait(lambda: _reason_pairs(fake_session.state()) == [(4, 1)]), fake_session.state()
    doc = fake_session.state() or {}
    assert doc["faultDetailAvailable"] is True
    assert doc["dropHoldReason"] == 1
    assert doc["faultTick"] == 12345
    assert doc["faultCause"] == 0x05
    # 位图不变时不重复查询 (正常运行时零往返)
    time.sleep(0.2)
    assert sum(1 for c, _ in tr.tx_log if c == P.CMD_GET_FAULT) == 1


def test_fault_detail_requeries_on_changed_bitmap_and_after_clear(
        fake_session: Session) -> None:
    tr = fake_session._arm._tr
    tr.fault_detail_available = True
    tr.joint_fault = 0b1000
    tr.fault_detail = (1, 1, [0, 0, 0, 1, 0, 0, 0], 0)
    assert _wait(lambda: _reason_pairs(fake_session.state()) == [(4, 1)]), fake_session.state()

    # 位图变了: 上一份原因不再描述当前锁存, 先丢掉再查。
    tr.fault_detail = (2, 2, [0, 6, 0, 0, 0, 0, 0], 0)
    tr.joint_fault = 0b10
    assert _wait(lambda: _reason_pairs(fake_session.state()) == [(2, 6)]), fake_session.state()
    assert sum(1 for c, _ in tr.tx_log if c == P.CMD_GET_FAULT) == 2

    # clear_faults 成功后缓存作废: 同一份位图仍锁存时要有新原因。
    tr.fault_detail = (3, 3, [0, 5, 0, 0, 0, 0, 0], 0)
    fake_session.execute("clear_faults", {})
    assert _wait(lambda: _reason_pairs(fake_session.state()) == [(2, 5)]), fake_session.state()
    assert sum(1 for c, _ in tr.tx_log if c == P.CMD_GET_FAULT) == 3

    # reset 与 clear_faults 同一条失效路径。
    tr.fault_detail = (4, 4, [0, 7, 0, 0, 0, 0, 0], 0)
    fake_session.execute("reset", {})
    assert _wait(lambda: _reason_pairs(fake_session.state()) == [(2, 7)]), fake_session.state()
    assert sum(1 for c, _ in tr.tx_log if c == P.CMD_GET_FAULT) == 4


def test_state_frame_localizes_fault_reasons_by_ui_locale(
        fake_session: Session) -> None:
    tr = fake_session._arm._tr
    tr.fault_detail_available = True
    tr.joint_fault = 0b1000
    tr.fault_detail = (1, 1, [0, 0, 0, 6, 0, 0, 0], 0)
    fake_session.set_ui_locale("en-US")
    try:
        assert _wait(lambda: any(
            r.get("title") == "following error too large"
            for r in (fake_session.state() or {}).get("faultReasons") or []))
    finally:
        fake_session.set_ui_locale("zh-CN")


def test_a_failed_fault_detail_query_stays_unavailable_and_is_not_retried(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    tr = fake_session._arm._tr
    tr.fault_detail_available = True
    tr.joint_fault = 0b100
    calls = {"n": 0}

    def boom(*_a, **_k):
        calls["n"] += 1
        raise RuntimeError("0x51 timeout")

    monkeypatch.setattr(fake_session._arm, "get_fault_detail", boom)
    assert _wait(lambda: calls["n"] == 1)
    time.sleep(0.15)
    assert calls["n"] == 1                 # 同一份位图不反复重试
    doc = fake_session.state() or {}
    assert doc["jointFault"] == 0b100
    assert doc["faultDetailAvailable"] is True
    assert doc["faultReasons"] == []


def test_old_firmware_without_bit11_never_queries_fault_detail(
        fake_session: Session) -> None:
    tr = fake_session._arm._tr
    tr.fault_detail_available = False
    tr.joint_fault = 0b10
    assert _wait(lambda: (fake_session.state() or {}).get(
        "jointFault") == 0b10), fake_session.state()
    time.sleep(0.1)
    doc = fake_session.state() or {}
    assert doc["faultDetailAvailable"] is False
    assert doc["faultReasons"] == []
    assert doc["faultAxes"] == [1]
    assert doc["fault"] == [{"joint": 2, "errCode": 0}]
    assert sum(1 for c, _ in tr.tx_log if c == P.CMD_GET_FAULT) == 0


# --------------------------------------------- 链路存活与断线自愈 (issue #48)
#
# 这一组的形状全部来自 issue #48 的实测: 设备重新枚举后, 会话继续报 `connected`、
# 广播重放最后一帧好数据, 而每条命令都撞 `TransportError: 写失败: [Errno 5]`。
# 判据分三层, 三条都要有, 缺一条就有一段是"看不见"的:
#   ① 状态帧不再到达 (`_poll_once` + `LINK_STALE_AFTER_S`);
#   ② 命令撞上传输层失败 (`execute` 里的 `except litearm.TransportError`);
#   ③ 断线后自愈, 或者明确告诉操作者没救回来 (`_recover_link`)。


def _connected_session(**kwargs) -> Session:
    """连上的假会话 —— 存活/自愈用例的共用前置 (默认关掉自愈, 除非显式要)。"""
    kwargs.setdefault("fake", True)
    kwargs.setdefault("poll_period", 0.02)
    kwargs.setdefault("state_push_interval", 0.05)
    kwargs.setdefault("reconnect", False)
    s = Session(**kwargs)
    assert s.connect() is True
    assert _wait(lambda: s.connected), f"假会话没连上: {s.arm_info()}"
    return s


def _freeze_state_stream(s: Session, monkeypatch, *, age: float = 60.0) -> None:
    """让"最近一帧状态帧"停在过去 —— 等价于固件那条 100Hz 被动流断了。

    ⚠ 判据是 `Msg.timestamp` (SDK 记的**到达时刻**), 所以只冻结内容是不够的: 这里连
    时刻一起冻住。`age` 用 60s 这样"一眼就是死"的差值, 免得与 `link_stale_after` 的
    边界纠缠 (边界本身由 `test_a_state_stream_...` 的窗口参数管)。
    """
    from litearm.arm import Msg

    real = s._arm.get_state
    frozen = Msg(value=real().value, hz=0.0, timestamp=time.monotonic() - age)
    monkeypatch.setattr(s._arm, "get_state", lambda *a, **k: frozen)


def test_a_state_stream_that_stops_marks_the_link_lost(monkeypatch) -> None:
    """① 状态帧不再到达 ⇒ 不再报 connected, 且 `conn` 帧里 `error` 有原因、`port` 清空。

    issue #48 的实测形状: `/proc/<pid>/fd/10 -> /dev/ttyACM1 (deleted)`, 而 `conn` 帧
    继续报 `"status":"connected","port":"/dev/ttyACM1"` 近三个小时。
    """
    s = _connected_session(link_stale_after=0.1)
    try:
        conn_frames: list[dict] = []
        s.add_listener(lambda ev: conn_frames.append(ev) if ev.get("t") == "conn" else None)
        before = s.arm_info()
        assert before["status"] == "connected" and before["port"] == "fake"

        _freeze_state_stream(s, monkeypatch)
        assert _wait(lambda: s.arm_info()["status"] == "error", timeout=5.0), \
            f"链路断了却还在报 {s.arm_info()['status']}"
        info = s.arm_info()
        assert s.connected is False
        assert info["port"] is None, f"端口必须清空 (报的是已经消失的口): {info}"
        assert info["error"] and "链路已断开" in info["error"], info
        assert "状态帧" in info["error"], f"原因要能看懂: {info['error']}"
        assert any(f["status"] == "error" and f["error"] for f in conn_frames), \
            f"没推过带原因的 conn 帧: {conn_frames}"
        assert s.state() is None, "断线之后不许再留着最后一帧好数据"
        assert s._recovering is False, "reconnect=False 时不该去自愈"
    finally:
        s.close()


def test_a_command_transport_error_marks_the_link_lost(monkeypatch) -> None:
    """② 命令撞上传输层失败 ⇒ 同一条命令照旧报错, 但会话当场落 error 态。

    上一版这里只看 `_status` 这个标志位, 于是"标志位说已连接、每条命令都 [Errno 5]"
    能一直持续下去 (issue #48 第 3 层)。
    """
    s = _connected_session()
    try:
        # 设备没了: 桩的读写路径都抛 `TransportError` (与真机 `[Errno 5]` 同一形状)。
        s._arm._tr.dfu_gone = True
        with pytest.raises(litearm.TransportError):
            s.execute("enable", {})
        info = s.arm_info()
        assert info["status"] == "error", info
        assert s.connected is False
        assert info["port"] is None
        assert "enable" in (info["error"] or ""), f"要说清是哪条命令: {info['error']}"
        # 之后的命令是"未连接", 不再重复撞链路 —— 前端与守护进程口径一致。
        with pytest.raises(NotConnectedCommandError):
            s.execute("get_tcp", {})
    finally:
        s.close()


def test_a_flash_erase_stall_is_not_read_as_a_dead_link(monkeypatch) -> None:
    """固件整扇区擦写期间状态流会断 **但它没死** —— 判活必须让路。

    依据在 SDK 自己的取证里: 固件自述擦写"~1s CPU 全停", 而给擦写开的看门狗豁免把它
    放宽到 ~8s (`hw_watchdog.h:28`)。不让路的话, 设置页按一次「保存参数」就会把好好的
    会话拆掉重连 —— 那比 #48 本身还糟。
    """
    s = _connected_session(reconnect=False, link_stale_after=0.1)
    try:
        # 帧停在**此刻** (不是"停在很久以前"): 擦写是"从现在起不再有新帧"。
        _freeze_state_stream(s, monkeypatch, age=0.0)
        assert s.execute("save_params", {}) is None
        time.sleep(0.5)
        info = s.arm_info()
        assert info["status"] == "connected", f"擦写被读成了断线: {info}"
        assert info["error"] is None
    finally:
        s.close()


def test_the_flash_grace_expires_and_a_real_death_is_still_caught(monkeypatch) -> None:
    """让路窗口**有界**: 窗口过了之后, 真的没了就照样判死 (别让步成永久失明)。"""
    from litearm_studio_daemon import session as session_mod

    monkeypatch.setattr(session_mod, "FLASH_STALL_GRACE_S", 0.2)
    s = _connected_session(reconnect=False, link_stale_after=0.1)
    try:
        _freeze_state_stream(s, monkeypatch, age=0.0)
        assert s.execute("save_params", {}) is None
        assert _wait(lambda: s.arm_info()["status"] == "error", timeout=5.0), \
            f"让路窗口过后仍不判死: {s.arm_info()}"
        assert "状态帧" in (s.arm_info()["error"] or "")
    finally:
        s.close()


def test_the_link_is_not_declared_dead_while_frames_keep_arriving() -> None:
    """保真哨兵: 帧还在到达时不许报断线 —— 误判会把好好的会话拆掉。"""
    from litearm_studio_daemon.session import LINK_STALE_AFTER_S

    assert LINK_STALE_AFTER_S >= 1.0, (
        "阈值不能压到一两百毫秒: 那点窗口分不清'链路断了'与'这一拍被负载拖慢', "
        "而后者的代价是把一条好链路关掉重连")
    s = _connected_session(link_stale_after=0.2)
    try:
        time.sleep(1.0)
        assert s.arm_info()["status"] == "connected", s.arm_info()
        assert s.state() is not None
    finally:
        s.close()


def test_recovery_re_establishes_the_session_without_a_manual_reconnect(monkeypatch) -> None:
    """③ 断线后自愈: 重新解析端口、重建会话、重新推状态 —— 不必手工断开+连接。"""
    s = _connected_session(reconnect=True, reconnect_period=0.05, reconnect_window=5.0,
                           link_stale_after=0.1)
    try:
        assert s._recover_thread is None
        _freeze_state_stream(s, monkeypatch)
        # 自愈换了一条**新的** `Arm` (旧的那条已经死了), 冻结只作用在旧对象上 ⇒
        # 新链路的帧照常到达, 状态自己回到 connected。
        assert _wait(lambda: s.connected, timeout=10.0), \
            f"没能自愈: {s.arm_info()} / recovering={s._recovering}"
        info = s.arm_info()
        assert info["status"] == "connected" and info["error"] is None, info
        assert info["port"] == "fake", info
        assert info["n"] == 7, info
        assert _wait(lambda: s.state() is not None), "自愈之后状态推送要回来"
        assert s._poll_thread is not None and s._poll_thread.is_alive()
    finally:
        s.close()


def test_recovery_reports_plainly_when_the_window_runs_out(monkeypatch) -> None:
    """③ 自愈失败也必须有结论: 窗口用尽后如实上报, 不是静默重试到天荒地老。"""
    s = _connected_session(reconnect=True, reconnect_period=0.05, reconnect_window=0.3,
                           link_stale_after=0.1)
    try:
        def no_device(self, target):
            raise litearm.TransportError(f"打开串口 {target} 失败: 设备还没回来")

        monkeypatch.setattr(Session, "_dial", no_device)
        _freeze_state_stream(s, monkeypatch)
        assert _wait(lambda: "自动重连" in (s.arm_info()["error"] or ""), timeout=10.0), \
            f"没上报自愈失败: {s.arm_info()}"
        info = s.arm_info()
        assert info["status"] == "error", info
        assert info["port"] is None, info
        assert "设备还没回来" in info["error"], info
        assert s.connected is False
        assert _wait(lambda: not s._recovering), "自愈线程结束了, 标志位要跟着落"
    finally:
        s.close()


def test_recovery_releases_the_dead_link_before_redialing(monkeypatch) -> None:
    """自愈**先关掉死链路**再重试 —— 这条顺序是"同一个节点名回来"能打开的前提。

    SDK 的 `SerialTransport` 有一张**进程内**的 `port -> 持有者` 登记表 (`_claim_port`),
    同一个端口名被另一条活着的链路占着时直接拒开。设备以**同一个名字**重新枚举完全常见
    (机器上只有这一个 CDC 口时必然如此), 不先 `close()` 掉旧句柄, 自愈会永远卡在
    "端口已被本进程内另一个传输占用"上。
    """
    s = _connected_session(reconnect=True, reconnect_period=0.05, reconnect_window=5.0,
                           link_stale_after=0.1)
    old = s._arm
    # ⚠ 传输对象要先抓在手里: `Arm.close()` 会把 `arm._tr` 置成 None (SDK 的收尾语义),
    # 关掉之后再想读"它当时关了没有"就没得读了。
    old_tr = old._tr
    seen: dict = {}

    def dial(self, target):
        seen["old_transport_closed_at_dial"] = old_tr.closed
        return Arm(port=target, transport_factory=build_fake_transport_factory()).connect()

    try:
        monkeypatch.setattr(Session, "_dial", dial)
        _freeze_state_stream(s, monkeypatch)
        assert _wait(lambda: s.connected and "old_transport_closed_at_dial" in seen,
                     timeout=10.0), f"没自愈: {s.arm_info()}"
        assert seen["old_transport_closed_at_dial"] is True, \
            "旧句柄没关就拿去重开 —— 同一个节点名回来时会被进程内登记挡住"
        assert s._arm is not old, "自愈之后必须是**新**的链路对象"
    finally:
        s.close()


def test_recovery_falls_back_to_the_rediscovered_port(monkeypatch) -> None:
    """③ 设备重新枚举 (节点名变了) 时自愈要能跟着走 —— 这是 #48 的实测现场。

    现场: `/dev/ttyACM1` 消失, 板子以 `/dev/ttyACM0` 回来。自愈必须**先放掉旧句柄**
    再按"上次的口 → --port → 自动发现"的顺序试, 否则永远打不开同一个名字的新节点。
    """
    s = Session(port="/dev/ttyACM1", port_finder=lambda: "/dev/ttyACM0",
                poll_period=0.02, state_push_interval=0.05,
                reconnect=True, reconnect_period=0.05, reconnect_window=5.0,
                link_stale_after=0.1)
    #: 板子重新枚举之后, 旧节点名就再也打不开了 —— 自愈只能靠自动发现那条路。
    re_enumerated = {"done": False}

    def dial(self, target):
        if re_enumerated["done"] and target != "/dev/ttyACM0":
            raise litearm.TransportError(f"打开串口 {target} 失败: No such file or directory")
        return Arm(port=target,
                   transport_factory=build_fake_transport_factory()).connect()

    monkeypatch.setattr(Session, "_dial", dial)
    try:
        assert s.connect() is True
        assert _wait(lambda: s.connected), f"没连上: {s.arm_info()}"
        assert s.arm_info()["port"] == "/dev/ttyACM1"
        re_enumerated["done"] = True
        _freeze_state_stream(s, monkeypatch)
        assert _wait(lambda: s.arm_info()["port"] == "/dev/ttyACM0", timeout=10.0), \
            f"没跟到重新枚举后的节点: {s.arm_info()}"
        assert s.connected is True
        assert s._recover_thread is not None
    finally:
        s.close()


def test_disconnect_cancels_an_in_flight_recovery(monkeypatch) -> None:
    """自愈在途时按断开: 它必须让位, **不许**事后把状态改回 connected。"""
    s = _connected_session(reconnect=True, reconnect_period=0.05, reconnect_window=5.0)
    dials: list[str] = []

    def no_device(self, target):
        dials.append(target)
        raise litearm.TransportError("设备还没回来")

    try:
        monkeypatch.setattr(Session, "_dial", no_device)
        _freeze_state_stream(s, monkeypatch)
        assert _wait(lambda: s._recovering, timeout=5.0), "自愈没起来"
        assert s.disconnect() is True, "取消一次自愈算「停掉了东西」, 不是 no-op"
        assert s.arm_info()["status"] == "disconnected"
        time.sleep(0.4)                       # 给自愈线程留下"事后翻案"的机会
        info = s.arm_info()
        assert info["status"] == "disconnected", f"断开被自愈覆盖了: {info}"
        assert info["error"] is None, info
        assert s.connected is False
    finally:
        s.close()


def test_manual_connect_does_not_dial_while_a_recovery_dial_is_in_flight(monkeypatch) -> None:
    """自愈正在 `_dial` 时来了手工连接: 两次打开必须**排队**, 不许重叠。

    现场 (2026-11-19 13:10:58): 自愈线程正在重试, 页面加载自动发了 `connect()`
    (`src/main.tsx:19`)。两条 `_dial` 同时打开 `/dev/ttyACM0`, SDK 的进程内登记表
    (`transport._claim_port`) 让后到的那条报"端口已被本进程内另一个传输占用" ——
    本该由自愈完成的连接反而以 `error` 收场。锁必须覆盖"打开 → 认领/丢弃"整段,
    只锁 `_dial` 本身不够: 先打开的那条会以"还没登记给会话"的身份继续占着口。
    """
    s = _connected_session(reconnect=True, reconnect_period=0.05, reconnect_window=5.0,
                           link_stale_after=0.1)
    guard = threading.Lock()
    active = {"now": 0, "max": 0}
    dialing = threading.Event()
    second_dialing = threading.Event()
    release = threading.Event()

    def dial(self, target):
        with guard:
            active["now"] += 1
            active["max"] = max(active["max"], active["now"])
            overlapped = active["now"] > 1
        dialing.set()
        if overlapped:
            second_dialing.set()
        try:
            # 第一条 (自愈) 停在这里, 给手工 `connect()` 足够时间挤进 `_dial`。
            release.wait(2.0)
            if overlapped:
                # 与 SDK 的 `_claim_port` 同形: 第二条传输撞上仍活着的那条, 响亮失败。
                raise litearm.TransportError(
                    f"端口 {target} 已被本进程内另一个传输占用")
            return Arm(port=target,
                       transport_factory=build_fake_transport_factory()).connect()
        finally:
            with guard:
                active["now"] -= 1

    try:
        monkeypatch.setattr(Session, "_dial", dial)
        _freeze_state_stream(s, monkeypatch)
        assert _wait(lambda: dialing.is_set(), timeout=5.0), "自愈没进到 _dial"
        assert s.connect() is True                 # 模拟页面加载自动发的连接
        # 修好之前, 第二条 `_dial` 会趁第一条还停在里面时挤进来 (它不必等任何锁);
        # 修好之后它只能等在 `_dial_lock` 外 —— 这里等不到才是对的。
        second_dialing.wait(1.0)
        release.set()
        assert _wait(lambda: s.connected and not s._recovering, timeout=10.0), \
            f"手工连接没收敛到 connected: {s.arm_info()}"
        with guard:
            peak = active["max"]
        assert peak == 1, (
            f"两次 _dial 重叠了 (最多同时 {peak} 条) —— "
            f"SDK 会报「端口已被本进程内另一个传输占用」")
    finally:
        release.set()
        s.close()


def test_manual_connect_during_the_link_loss_broadcast_does_not_hit_the_old_port(
        monkeypatch) -> None:
    """链路判死与"登记死链路"必须在**同一个临界区**发布。

    `_note_link_lost` 一旦把 `_arm = None` / `error` 发出去, 手工 `connect()` 就
    允许进来 dial。如果 `_retired_arm` 要等到后面的广播之后才登记, 这段窗口里那次
    dial 会绕开 `_dial_and_claim` 的 drain, 直接撞上旧句柄仍占着的串口 —— SDK 的
    进程内登记表同样报"端口已被本进程内另一个传输占用"。窗口只有一次
    `log/obs/broadcast` 那么长, 这里用阻塞的 listener 把它稳定撑开。
    """
    s = _connected_session(reconnect=True, reconnect_period=0.05, reconnect_window=5.0,
                           link_stale_after=0.1)
    old = s._arm
    #: 提前抓住传输对象: `Arm.close()` 会把 `arm._tr` 置成 None。
    old_tr = old._tr
    in_window = threading.Event()
    release_window = threading.Event()
    dial_seen = threading.Event()

    def listener(ev):
        # 只拦链路判死那一条 —— `connect()` 自己也会推 `conn`, 拦错了会把测试自己卡住。
        if (ev.get("t") == "conn" and ev.get("status") == "error"
                and not in_window.is_set()):
            in_window.set()
            release_window.wait(5.0)

    def dial(self, target):
        dial_seen.set()
        if not old_tr.closed:
            # 与 SDK 的 `_claim_port` 同形: 旧句柄还活着时, 第二次打开必须响亮失败。
            raise litearm.TransportError(
                f"端口 {target} 已被本进程内另一个传输占用")
        return Arm(port=target,
                   transport_factory=build_fake_transport_factory()).connect()

    try:
        monkeypatch.setattr(Session, "_dial", dial)
        _freeze_state_stream(s, monkeypatch)
        s.add_listener(listener)
        # 等 `_note_link_lost` 停在广播里: 此刻 `_arm` 已是 None, 窗口正开着。
        assert _wait(lambda: in_window.is_set(), timeout=5.0), "没进入链路判死窗口"
        assert s.connect() is True                 # 模拟窗口里来的手工/页面加载连接
        assert dial_seen.wait(5.0), "手工连接没有走到 _dial"
        release_window.set()
        assert _wait(lambda: s.connected, timeout=10.0), \
            f"窗口内发起的连接没收敛到 connected: {s.arm_info()}"
        assert s.arm_info()["error"] is None, s.arm_info()
    finally:
        release_window.set()
        s.close()


def test_stopping_the_poll_thread_really_stops_it() -> None:
    """`_stop_polling()` 必须**真的**停掉线程, 不是"等满 1s 然后留着它空转"。

    ⚠ 上一版: 循环判的是 `_stop` (只有整个会话收尾才置), 而 `_stop_polling()` 只清引用
    再 `join(1.0)` ⇒ 每次 `disconnect()` 白等 1s, 每次重连多留一条 50Hz 空转线程。
    断线自愈要反复"停轮询 → 重连 → 再起轮询", 这条泄漏会一次一条地攒下去。
    """
    s = _connected_session()
    try:
        old = s._poll_thread
        assert old is not None and old.is_alive()
        t0 = time.monotonic()
        assert s.disconnect() is True
        assert not old.is_alive(), "轮询线程在 disconnect() 之后还活着"
        assert time.monotonic() - t0 < 0.9, (
            "停轮询不该靠 join 超时兜底 —— 那正是线程没停下来的症状")
    finally:
        s.close()


def test_reconnect_after_disconnect_does_not_pile_up_poll_threads() -> None:
    """连→断→连 之后只许有一条轮询线程 (上一版每轮多留一条)。"""
    s = _connected_session()
    try:
        for _ in range(3):
            assert s.disconnect() is True
            assert s.connect() is True
            assert _wait(lambda: s.connected)
        alive = [th for th in threading.enumerate() if th.name == "litearm-state-poll"]
        assert len(alive) == 1, f"攒下了 {len(alive)} 条轮询线程"
    finally:
        s.close()


def test_enabled_idle_frame_is_pushed_as_ready(fake_session: Session,
                                               monkeypatch) -> None:
    """真机 (`Litearm1.8.0-7J`) 使能且静止的那一帧推出去必须是 `ready` (issue 32)。

    假固件停在 `MOVE_J` (`mode=1`), 复现不了; 这里把真机那一帧注入 `get_state()`,
    再走**整条推送链** (轮询线程 → 监听器 → `/ws`)。前端只认 `ready`/`moving`/
    `zero_gravity` 为可运行, 读到 `disabled` 就把已使能的臂显示成未使能、开关点不动。
    """
    from litearm.arm import Msg
    from litearm.state import JointState, RobotState

    frame = RobotState(mode=0, mode_name="INIT", flags=(1 << 9) | 0b10,
                       flag_names=["WD_TRIPPED"], seq=1,
                       joints=[JointState(tau=0.4, err=1) for _ in range(7)])
    monkeypatch.setattr(
        Arm, "get_state",
        lambda self, *a, **k: Msg(value=frame, hz=100.0, timestamp=time.monotonic()),
    )

    seen: list[dict] = []
    fake_session.add_listener(lambda ev: seen.append(ev))
    assert _wait(lambda: any(
        e.get("t") == "state"
        and e["state"]["state"] == "ready"
        and e["state"]["enabled"] is True
        and e["state"]["mode"] == 0
        for e in seen
    )), f"使能且静止的 INIT 帧没读成 ready: {seen[-1] if seen else None}"


# ------------------------------------------------- 连接收尾的失败必须被看见

def test_connect_reports_the_resolved_port(fake_session: Session) -> None:
    """端口由**会话自己**记 —— SDK 的 `Arm` 没有公开 `port`, 上一版这里恒为 None。"""
    assert fake_session.arm_info()["port"] == "fake"


def test_connect_completion_failure_lands_in_error_not_silence(monkeypatch) -> None:
    """回归用例: 连接**收尾**抛异常时必须落 `error` 态, 而不是静默停在 connected。

    收尾跑在**没人读取的 Future** 上, 上一版让 `AttributeError` 逃出去 ⇒ 前端看到
    `connected`、状态帧却永远不来, 而日志里一个错都没有。
    """
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05)

    def boom() -> None:
        raise AttributeError("'Arm' object has no attribute 'port'")

    monkeypatch.setattr(s, "_start_polling", boom)
    try:
        assert s.connect() is True
        assert _wait(lambda: s.arm_info()["status"] == "error", timeout=10.0), \
            f"应收敛到 error 态, 实际 {s.arm_info()}"
        assert "AttributeError" in (s.arm_info()["error"] or "")
        assert s.connected is False
    finally:
        s.close()


# ------------------------------------------------- 关节级参数命令

def test_get_joint_params_returns_one_entry_per_joint(fake_session: Session) -> None:
    params = fake_session.execute("get_joint_params", {})
    assert isinstance(params, list)
    assert len(params) == 7
    for i, jp in enumerate(params):
        assert jp["idx"] == i
        for key in ("kp", "kd", "tau_max", "q_min", "q_max"):
            assert isinstance(jp[key], float), f"{key} 应是 float"
        assert jp["q_min"] < jp["q_max"]


def test_set_joint_limits_is_visible_on_readback(fake_session: Session) -> None:
    fake_session.execute("set_joint_limits", {"idx": 2, "q_min": -0.25, "q_max": 0.75})
    jp = fake_session.execute("get_joint_params", {})[2]
    assert jp["q_min"] == pytest.approx(-0.25)
    assert jp["q_max"] == pytest.approx(0.75)


def test_set_joint_param_is_visible_on_readback(fake_session: Session) -> None:
    fake_session.execute("set_joint_param",
                         {"idx": 1, "kp": 12.5, "kd": 0.75, "tau_max": 3.5})
    jp = fake_session.execute("get_joint_params", {})[1]
    assert jp["kp"] == pytest.approx(12.5)
    assert jp["kd"] == pytest.approx(0.75)
    assert jp["tau_max"] == pytest.approx(3.5)


@pytest.mark.parametrize("params", [
    {},                                        # 缺 idx
    {"idx": -1, "q_min": 0.0, "q_max": 1.0},   # 负数
    {"idx": 1.5, "q_min": 0.0, "q_max": 1.0},  # 非整数
    {"idx": 0, "q_min": 0.0},                  # 缺 q_max
    {"idx": 0, "q_min": "0", "q_max": 1.0},    # 字符串
])
def test_set_joint_limits_validates_its_arguments(fake_session: Session,
                                                  params: dict) -> None:
    with pytest.raises(ValueError):
        fake_session.execute("set_joint_limits", params)


@pytest.mark.parametrize("params", [
    {},                                             # 全缺
    {"idx": 0, "kd": 1.0, "tau_max": 1.0},          # 缺 kp
    {"idx": 0, "kp": 1.0, "kd": 1.0},               # 缺 tau_max
    {"idx": 0, "kp": 1.0, "kd": 1.0, "tau_max": None},
])
def test_set_joint_param_validates_its_arguments(fake_session: Session,
                                                 params: dict) -> None:
    with pytest.raises(ValueError):
        fake_session.execute("set_joint_param", params)


def test_save_params_is_rejected_while_enabled(fake_session: Session) -> None:
    """固件要求失能才允许擦写 flash —— 这条拒绝必须**如实传出去**。"""
    from litearm.errors import CommandRejectedError

    fake_session.execute("enable", {})
    with pytest.raises(CommandRejectedError) as ei:
        fake_session.execute("save_params", {})
    assert ei.value.code == 0x04


def test_save_params_succeeds_when_disabled(fake_session: Session) -> None:
    fake_session.execute("disable", {})
    assert fake_session.execute("save_params", {}) is None


# ------------------------------------------------- 载荷 / 前馈系数 / 固件自检

def test_set_payload_is_visible_on_readback(fake_session: Session) -> None:
    fake_session.execute("set_payload", {"mass": 1.25, "com": [0.1, -0.2, 0.05]})
    assert fake_session.execute("get_ff_scalar", {"item": 4, "sub": 0}) == \
        pytest.approx(1.25)
    for sub_idx, want in enumerate((0.1, -0.2, 0.05)):
        got = fake_session.execute("get_ff_scalar", {"item": 5, "sub": sub_idx})
        assert got == pytest.approx(want)


def test_set_payload_defaults_com_to_zero(fake_session: Session) -> None:
    fake_session.execute("set_payload", {"mass": 0.5})
    assert fake_session.execute("get_ff_scalar", {"item": 5, "sub": 0}) == \
        pytest.approx(0.0)


def test_gravity_and_inertia_scale_roundtrip(fake_session: Session) -> None:
    gs = [1.0, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6]
    isc = [0.9] * 7
    fake_session.execute("set_gravity_scale", {"values": gs})
    fake_session.execute("set_inertia_scale", {"values": isc})
    assert fake_session.execute("get_ff_vec", {"item": 7}) == pytest.approx(gs)
    assert fake_session.execute("get_ff_vec", {"item": 8}) == pytest.approx(isc)


def test_gravity_vector_roundtrip(fake_session: Session) -> None:
    fake_session.execute("set_gravity_vector", {"g": [0.0, 0.0, -9.81]})
    got = [fake_session.execute("get_ff_scalar", {"item": 6, "sub": i})
           for i in range(3)]
    assert got == pytest.approx([0.0, 0.0, -9.81])


def test_fake_reports_the_firmware_default_gravity_vector(fake_session: Session) -> None:
    """假设备出厂就该是正装 —— 否则「安装方向」页一上来读到 `[0,0,0]`。

    真固件的 gravity 出厂值是 `(0, 0, -9.81)`（见 `params`/`flash_store` 的默认值），
    页面的「读当前」与下发后的自检都以它作基线。
    """
    got = [fake_session.execute("get_ff_scalar", {"item": 6, "sub": i})
           for i in range(3)]
    assert got == pytest.approx([0.0, 0.0, -9.81], abs=1e-6)


def test_set_gravity_vector_moves_the_model_gravity_term(fake_session: Session) -> None:
    """「安装方向」下发后的自检：写不同方向 `G(q)` 必须变，写同值不该变。

    ⚠ 这是唯一能证明"重力向量真的进了动力学模型"的判据（读回只证明字节落位）。
    曾经桩固件的 `G(q)` 与 gravity 向量完全无关，于是 `--fake` 下每一次改装向都报
    「G(q) 没有按预期变化」—— 一条只属于假件的失败。
    """
    q = [0.0] * 7
    upright = fake_session.execute("get_gravity", {"q": q})

    fake_session.execute("set_gravity_vector", {"g": [9.81, 0.0, 0.0]})
    side = fake_session.execute("get_gravity", {"q": q})
    assert max(abs(a - b) for a, b in zip(upright, side)) > 1e-6

    # 写同值不该再动 —— 自检的另一半（没改动 ⇒ G 不该变）。
    fake_session.execute("set_gravity_vector", {"g": [9.81, 0.0, 0.0]})
    assert fake_session.execute("get_gravity", {"q": q}) == pytest.approx(side)


def test_get_gravity_follows_the_pose_it_is_given(fake_session: Session) -> None:
    """`get_gravity` 是"写进去了没有"的判据，所以姿态必须真的进到固件那一侧。

    桩固件的 G(q) 只让 J1 那一项随 `q[1]` 变（见 `litearm.testing`），于是"换一个
    姿态、G 的第一项跟着变"正好证明 `q` 被送进了 0x39，而不是被忽略后随便回一帧。
    ⚠ 其余分量只跟模型质量与 gravity 向量有关，与**姿态**无关（见
    `build_fake_transport_factory` 对 G(q) 的补算）。
    """
    upright = fake_session.execute("get_gravity", {"q": [0.0] * 7})
    tilted = fake_session.execute("get_gravity", {"q": [0.0, 0.4, 0.0, 0.0, 0.0, 0.0, 0.0]})

    assert len(upright) == len(tilted) == 7
    assert all(isinstance(v, float) for v in upright)
    assert tilted[0] != upright[0]
    # 其余分量只跟模型质量有关，与姿态无关 —— 换姿态不该把它们也搅动。
    assert tilted[1:] == pytest.approx(upright[1:])


def test_get_gravity_without_q_uses_the_last_state_frame(fake_session: Session) -> None:
    """省略 `q` 时用**最近一帧状态**的姿态（页面自检的默认路径）。"""
    assert _wait(lambda: fake_session.state() is not None), "假会话没推出状态帧"

    got = fake_session.execute("get_gravity", {})

    assert len(got) == 7
    assert got == pytest.approx(fake_session.execute("get_gravity", {"q": [0.0] * 7}))


def test_kin_bench_returns_timings_and_link(fake_session: Session) -> None:
    bench = fake_session.execute("kin_bench", {})
    assert isinstance(bench, dict)
    assert set(bench) == {"raw", "timings", "link"}
    assert isinstance(bench["raw"], str) and bench["raw"]
    assert isinstance(bench["timings"], dict)
    assert isinstance(bench["link"], dict)


def test_reset_factory_params_requires_disarmed(fake_session: Session) -> None:
    from litearm.errors import CommandRejectedError

    fake_session.execute("enable", {})
    with pytest.raises(CommandRejectedError):
        fake_session.execute("reset_factory_params", {})
    fake_session.execute("disable", {})
    assert fake_session.execute("reset_factory_params", {}) is None


@pytest.mark.parametrize("method,params", [
    ("set_payload", {}),                                   # 缺 mass
    ("set_payload", {"mass": 1.0, "com": [0.0, 0.0]}),     # com 长度不对
    ("set_gravity_scale", {"values": [1.0] * 3}),          # 需 7 值
    ("set_inertia_scale", {}),                             # 缺 values
    ("set_gravity_vector", {"g": [0.0, 0.0]}),             # 需 3 值
    ("get_ff_vec", {}),                                    # 缺 item
    ("get_ff_scalar", {"item": "7"}),                      # item 非整数
    ("get_gravity", {"q": [0.0] * 6}),                     # 模型恒 7 关节, 长度不对
])
def test_calibration_commands_validate_their_arguments(fake_session: Session,
                                                       method: str,
                                                       params: dict) -> None:
    with pytest.raises(ValueError):
        fake_session.execute(method, params)


# ------------------------------------------------- 授权/激活 (只读那一半)

def test_license_reads_the_record_and_names_the_state(fake_session: Session) -> None:
    """已激活: 记录照读, 并且把 `state` 翻译成**可读名** (界面直接显示, 不再自己映射)。"""
    info = fake_session.execute("license", {})
    assert info["supported"] is True
    assert info["activated"] is True and info["state"] == 1
    assert info["stateName"] == "activated"
    assert info["factoryMode"] is False
    # ⚠ UID 必须是**签发器要的那个形态**: 24 位小写 hex (厂商的 `--uid` 参数)。
    assert len(info["uid"]) == 24 and info["uid"] == info["uid"].lower()
    assert set(info["uid"]) <= set("0123456789abcdef")


def test_license_reports_an_unactivated_arm_as_a_state_not_an_error(
        fake_session: Session) -> None:
    """未激活不是错误 —— 而且**UID 照回** (否则没法给这台机器签凭据)。"""
    fake_session._arm._tr.activated = False
    info = fake_session.execute("license", {})
    assert info["supported"] is True
    assert info["activated"] is False and info["state"] == 0
    assert info["stateName"] == "not_activated"
    assert len(info["uid"]) == 24
    assert (info["custId"], info["issued"], info["flags"]) == (0, 0, 0)


def test_license_maps_a_firmware_without_the_command_to_supported_false(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """固件明确"没有这条命令" -> `supported=False` (界面据此说"固件太旧")。"""
    def _unsupported(*_a, **_kw):
        raise litearm.UnsupportedByFirmwareError("ERR [2F,00] —— 固件没有实现这条命令",
                                                cmd=0x2F, code=0x00)

    monkeypatch.setattr(fake_session._arm, "license", _unsupported)
    assert fake_session.execute("license", {}) == {"supported": False}


def test_license_maps_a_missing_reply_to_supported_none(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """没读到 (超时) -> `supported=None`, **不许**冒出去变成"N 运动超时"。

    ⚠ 旧固件今天走的正是这一条 (SDK 的探测帧读不到那条 `ERR{0x2F,0x00}`, 见
    `_license_dict` 的说明)。它和"固件确报不支持"是两句话, 界面也得给两种说法。
    """
    def _timeout(*_a, **_kw):
        raise litearm.MotionTimeoutError("get_license 无应答(超时 1.0s)")

    monkeypatch.setattr(fake_session._arm, "license", _timeout)
    assert fake_session.execute("license", {}) == {"supported": None}


def test_license_lets_a_real_link_failure_propagate(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """链路真断了要**照旧抛** —— 折成 `supported=None` 会把断线说成"读不到授权"。"""
    def _dead(*_a, **_kw):
        raise litearm.TransportError("读线程已退出")

    monkeypatch.setattr(fake_session._arm, "license", _dead)
    with pytest.raises(litearm.TransportError):
        fake_session.execute("license", {})


# ------------------------------------------------- 激活 (在线领凭据)

LICENSE_DOC = {"format": 1, "uid": "101112131415161718191a1b", "cust_id": 1042,
               "issued": 20260929, "flags": 0, "mac": "00112233445566778899aabbccddeeff"}


def _payload(**over):
    """一份填满的注册信息 —— 八个字段与激活网站的表单同集（见 `test_activation.py`）。"""
    doc = {
        "uid": LICENSE_DOC["uid"],
        "contact": {"name": "张三", "phone": "13800000000", "organization": "某大学",
                    "wechatId": "zhangsan_wx", "email": "z@example.com", "region": "上海",
                    "industry": "教育", "purpose": "科研教学"},
        "consent": {"granted": True},
    }
    doc.update(over)
    return doc


def _unlicensed(session: Session):
    """把假设备变成"未激活" —— 激活这条路上的起点。"""
    session._arm._tr.activated = False
    return session._arm._tr


def test_activate_posts_the_consented_request_then_writes_the_credential(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    tr = _unlicensed(fake_session)
    seen: dict = {}

    def fake_post(base_url, request, *, expected_uid=None, **_kw):
        seen.update(url=base_url, request=request, uid=expected_uid)
        return activation.parse_license(LICENSE_DOC)

    monkeypatch.setattr(activation, "request_license", fake_post)
    rec = fake_session.execute("activate", _payload())

    assert seen["url"] == activation.DEFAULT_ACTIVATION_URL
    assert seen["request"]["consent"]["granted"] is True
    # 注册信息**整份**发出去：网站的表单有哪几项，这里就有哪几项。
    assert seen["request"]["contact"] == _payload()["contact"]
    # 期望 UID 取自**设备**, 不是客户端填的那个。
    assert seen["uid"] == LICENSE_DOC["uid"]
    assert rec["activated"] is True
    assert tr.license_cust_id == 1042


def test_activate_refuses_without_consent_before_any_request(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """同意是硬门禁: 未勾选时**一个请求都不发**。"""
    called: list = []
    monkeypatch.setattr(activation, "request_license",
                        lambda *a, **k: called.append(1))
    p = _payload()
    p.pop("consent")
    with pytest.raises(activation.ActivationError) as ei:
        fake_session.execute("activate", p)
    assert ei.value.reason == "consent_required"
    assert called == []


def test_activate_refuses_a_uid_that_is_not_this_machine(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(activation, "request_license",
                        lambda *a, **k: pytest.fail("不该发请求"))
    with pytest.raises(activation.ActivationError) as ei:
        fake_session.execute("activate", _payload(uid="ff" * 12))
    assert ei.value.reason == "uid_mismatch"


def test_activate_refuses_when_the_device_uid_cannot_be_read(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """设备 UID 读不到时**一个请求都不发** —— 不许拿客户端填的 UID 出网。

    ⚠ 退回客户端 UID 会把注册信息 (个人信息) 发到一个没人核实过的 UID 上, 而写入注定
    失败。判据见 `docs/ACTIVATION.md` §3: UID 必须来自设备的授权记录。
    """
    called: list = []
    monkeypatch.setattr(activation, "request_license",
                        lambda *a, **k: called.append(1))
    monkeypatch.setattr("litearm_studio_daemon.session._license_dict",
                        lambda arm: {"supported": None})
    with pytest.raises(activation.ActivationError) as ei:
        fake_session.execute("activate", _payload())
    assert ei.value.reason == "device_uid_unavailable"
    assert called == []


def test_activate_names_a_firmware_without_license_support(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """旧固件说的是"没有授权功能、请升级", 不是"读不到、请重试"。

    ⚠ 上游 SDK 的 `license()` 少传 `echo_cmd`, 旧固件的 `ERR{0x2F,0x00}` 变成超时, 于是
    "这台根本没这功能"与"这次没读到"在当前 SDK 上长得一样 —— 只能靠固件版本区分。
    """
    called: list = []
    monkeypatch.setattr(activation, "request_license",
                        lambda *a, **k: called.append(1))
    monkeypatch.setattr("litearm_studio_daemon.session._license_dict",
                        lambda arm: {"supported": None})
    fake_session._arm.firmware = "Litearm1.7.0-7J"
    fake_session._arm.fw_version = (1, 7, 0)
    with pytest.raises(activation.ActivationError) as ei:
        fake_session.execute("activate", _payload())
    assert ei.value.reason == "firmware_unsupported"
    assert called == []


def test_activate_does_not_hold_the_command_executor_while_waiting_on_the_network(
        fake_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    """等激活服务的那十几秒里, 别的命令必须还能跑。

    ⚠ 执行器是**单线程**的: 把网络等待也放上去, 操作员在这段时间里连 `movej` 都发不
    出去 —— 急停/失能仍可达, 但"能急停"不等于"能动一下"。判据是"另起一条命令能不能
    在 activate 还没返回时就跑完"。
    """
    tr = _unlicensed(fake_session)
    entered = threading.Event()
    release = threading.Event()

    def slow_post(base_url, request, *, expected_uid=None, **_kw):
        entered.set()
        release.wait(10)
        return activation.parse_license(LICENSE_DOC)

    monkeypatch.setattr(activation, "request_license", slow_post)

    done: dict = {}
    worker = threading.Thread(
        target=lambda: done.update(rec=fake_session.execute("activate", _payload())),
        daemon=True)
    worker.start()
    try:
        assert entered.wait(5), "没走到网络那一步"

        other: dict = {}
        probe = threading.Thread(
            target=lambda: other.update(v=fake_session.execute("license", {})),
            daemon=True)
        probe.start()
        probe.join(3.0)
        assert not probe.is_alive(), "license 被 activate 堵住了 —— 执行器仍被网络等待占着"
        assert other["v"]["supported"] is True
    finally:
        release.set()
        worker.join(10)

    assert done["rec"]["activated"] is True
    assert tr.license_cust_id == 1042


def test_activate_says_so_when_the_service_is_not_configured() -> None:
    """未配置地址时当场说清, 而不是转圈等超时。"""
    s = Session(fake=True, activation_url="", poll_period=0.05, state_push_interval=0.05)
    try:
        assert s.connect() is True
        assert _wait(lambda: s.connected), f"假会话没连上: {s.arm_info()}"
        _unlicensed(s)
        with pytest.raises(activation.ActivationError) as ei:
            s.execute("activate", _payload())
        assert ei.value.reason == "unconfigured"
    finally:
        s.close()


def test_fake_unactivated_transport_reports_an_unlicensed_bench_device() -> None:
    """`--fake-unactivated` 的落点: 假设备是**未激活**的那台。

    没有硬件时这是唯一能看到授权面板与注册表单的办法 (桩默认是"已授权的板子")。
    """
    arm = Arm(port="fake", transport_factory=build_fake_transport_factory(activated=False))
    try:
        arm.connect()
        lic = arm.license()
        # 未激活也回 UID —— 表单要靠它。
        assert lic.activated is False and lic.state == 0 and len(lic.uid_hex) == 24
        # 使能被拒的是**授权那条码**, 与真机一致 (这样"未激活"的提示也能顺带验)。
        with pytest.raises(litearm.CommandRejectedError) as ei:
            arm.enable()
        assert (ei.value.cmd, ei.value.code) == (0x10, 0x08)
    finally:
        arm.close()


def test_fake_transport_is_activated_by_default() -> None:
    """默认不变: `--fake` 起来的是一台已授权的板子 (授权面板只显示状态, 不出表单)。"""
    arm = Arm(port="fake", transport_factory=build_fake_transport_factory())
    try:
        arm.connect()
        assert arm.license().activated is True
    finally:
        arm.close()


def test_fake_unactivated_session_exposes_the_form_path() -> None:
    s = Session(fake=True, fake_activated=False, poll_period=0.05, state_push_interval=0.05)
    try:
        assert s.connect() is True
        assert _wait(lambda: s.connected), f"假会话没连上: {s.arm_info()}"
        info = s.execute("license", {})
        assert info["activated"] is False and info["state"] == 0
        assert len(info["uid"]) == 24
    finally:
        s.close()
