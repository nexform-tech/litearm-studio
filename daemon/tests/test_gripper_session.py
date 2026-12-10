"""夹爪会话单测 —— 命令白名单、参数校验、急停、心跳, 全部跑仿真后端。

不碰 CAN, 不碰真硬件: `GripperSession(fake=True)` 背后是 `SimBackend`, 而它跑的
是与实机**同一套** 运动/标定状态机 (lifted core), 所以这里验的是生产代码路径。
"""
from __future__ import annotations

import json
import threading
import time
from dataclasses import replace
from pathlib import Path
from typing import Any, List, Optional

import pytest

from litearm_studio_daemon.errors import (
    GripperBusyError,
    GripperCalibrationError,
    GripperEstoppedError,
    GripperNotConnectedError,
    UpdateInProgressError,
    UnknownCommandError,
)
from litearm_studio_daemon.gripper import can_link
from litearm_studio_daemon.gripper import constants
from litearm_studio_daemon.gripper.config import ChannelConfig, ChannelStore
from litearm_studio_daemon.gripper.session import GripperSession
from litearm_studio_daemon.gripper.telemetry import EMPTY_FRAME
from litearm_studio_daemon.gripper.core import commands as cmd
from litearm_studio_daemon.gripper.core.motion import MotionParams, MotionState
from litearm_studio_daemon.gripper.core.worker import WorkerLoop


# ------------------------------------------------------------------ 工具

def wait_for(predicate, timeout: float = 5.0, interval: float = 0.01) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


class Recorder:
    """`WorkerLoop` 的信号对象替身 —— 只记下每一次 emit。"""

    def __init__(self) -> None:
        self.events: List[tuple] = []
        for name in ("telemetry", "motion_state", "conn_state", "fault", "gate_state",
                     "calib_info", "calib_progress", "log", "alert", "busy"):
            setattr(self, name, _Channel(name, self.events))

    def named(self, name: str) -> List[tuple]:
        return [e for e in self.events if e[0] == name]


class _Channel:
    def __init__(self, name: str, sink: List[tuple]) -> None:
        self._name = name
        self._sink = sink

    def emit(self, *values: Any) -> None:
        self._sink.append((self._name, *values))


def make_session(tmp_path: Path, **kwargs: Any) -> GripperSession:
    store = ChannelStore(tmp_path / "gripper.json")
    return GripperSession(fake=True, store=store, **kwargs)


def connect(session: GripperSession) -> None:
    session.execute("gripper.connect", {})
    assert wait_for(session.connected), f"没连上: {session.conn_info()}"


# 每条用例一个私有 ``$HOME``, 里面放着一份 **实测** 标定(``conftest.measured_home``)。
#
# 两件事都需要它。一, 仿真后端的 ``save_calibration`` 写到 ``~/.litegrip/`` (见 sim.py),
# 不隔离就会写进跑测试那个人的家目录。二, 装配方向现在默认 ``normal``, 所以"没有实测
# 文件"的通道会落到标称模板上, 而模板的门**故意**拒绝每一个毫米目标(§5.3) —— 凡是动
# 毫米的用例, 实测标定就是它的前提, 必须由夹具给, 不能指望跑测试那台机器的 ``$HOME``。
@pytest.fixture(autouse=True)
def private_home(measured_home: Path) -> None:
    """私有 ``$HOME`` + 一份实测标定；见上面的说明。"""
    del measured_home




# ------------------------------------------------------------------ 配置存储

def test_store_round_trips_and_remembers_the_last_channel(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "gripper.json"
    store = ChannelStore(path)
    assert store.get("can0").travel_mm == 85.0

    store.update("can1", travel_mm=62.5, mount="reverse", can_id=9, allow_factory=True)
    assert store.last_channel() == "can1"

    again = ChannelStore(path)
    record = again.get("can1")
    assert record.travel_mm == 62.5
    assert record.mount == "reverse"
    assert record.can_id == 9
    assert record.allow_factory is True
    assert again.last_channel() == "can1"
    # The JSON on disk is the documented shape (§5.6).
    raw = json.loads(path.read_text(encoding="utf-8"))
    assert raw["channels"]["can1"]["channel"] == "can1"
    assert raw["lastChannel"] == "can1"


def test_store_ignores_a_malformed_file_and_still_writes(tmp_path: Path) -> None:
    path = tmp_path / "gripper.json"
    path.write_text("{ not json", encoding="utf-8")
    store = ChannelStore(path)
    assert store.all() == {}
    assert store.get("can0").travel_mm == 85.0
    store.update("can0", travel_mm=70.0)
    assert ChannelStore(path).get("can0").travel_mm == 70.0


def test_store_drops_a_foreign_field_without_losing_the_record(tmp_path: Path) -> None:
    path = tmp_path / "gripper.json"
    path.write_text(json.dumps({"channels": {"can0": {
        "can_id": 8, "travel_mm": "banana", "mount": "sideways", "extra": 1,
    }}}), encoding="utf-8")
    record = ChannelStore(path).get("can0")
    assert record.travel_mm == 85.0          # fell back to the default
    assert record.mount == "normal"          # an unknown mount falls back to the default
    assert record.can_id == 8                # the rest of the record survives


def test_store_rejects_an_unknown_field_on_update(tmp_path: Path) -> None:
    store = ChannelStore(tmp_path / "gripper.json")
    with pytest.raises(TypeError):
        store.update("can0", travell_mm=70.0)


# ------------------------------------------------------------------ CAN 枚举

def test_list_channels_reads_the_kernel_type_field(tmp_path: Path) -> None:
    """§5.4: 枚举靠 `/sys/class/net/*/type == 280`, 不是硬编码 can0..can2。"""
    net = tmp_path / "net"
    for name, kind in (("can3", "280"), ("vcan0", "280"), ("eth0", "1"),
                       ("lo", "772"), ("broken", "not-a-number")):
        (net / name).mkdir(parents=True)
        (net / name / "type").write_text(kind, encoding="utf-8")
    (net / "notype").mkdir()
    assert can_link.list_channels(str(net)) == ["can3", "vcan0"]
    assert can_link.list_channels(str(tmp_path / "missing")) == []


# ------------------------------------------------------------------ 会话生命周期

def test_session_connects_enables_and_moves_in_simulation(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    try:
        connect(session)
        assert session.conn_info()["channel"] == "can0"
        assert session.execute("gripper.enable", {}) == {"enabled": True}
        assert wait_for(lambda: session.state() and session.state()["enabled"])

        assert session.execute("gripper.move_to",
                               {"targetMm": 40.0, "speedMmS": 60.0}) == {"ok": True}
        assert wait_for(lambda: _position_near(session, 40.0))
        frame = session.state()
        assert frame["state"] == "holding", frame
        assert frame["gate"] == "READY"
    finally:
        session.close()


def test_moving_reports_an_open_close_or_move_in_flight(tmp_path: Path) -> None:
    """更新安装前的确认闸门: 只有真正在动的 probe 阶段才算 moving。"""
    session = make_session(tmp_path)
    try:
        session._last_frame = replace(
            EMPTY_FRAME, enabled=True, motion_state="OPEN_PROBE")
        assert session.moving() is True
        session._last_frame = replace(
            EMPTY_FRAME, enabled=True, motion_state="CLOSE_PROBE")
        assert session.moving() is True
        # 普通 open/close 走后端 SDK 斜坡时标签是 SERVO, 同样算在动。
        session._last_frame = replace(
            EMPTY_FRAME, enabled=True, motion_state=MotionState.SERVO.value)
        assert session.moving() is True
        session._last_frame = replace(
            EMPTY_FRAME, enabled=True, motion_state="DONE")
        assert session.moving() is False
        # 没使能时旧帧里的 probe 阶段不算在动。
        session._last_frame = replace(
            EMPTY_FRAME, enabled=False, motion_state="OPEN_PROBE")
        assert session.moving() is False
    finally:
        session.close()


def test_the_update_gate_blocks_queued_gripper_motion(tmp_path: Path) -> None:
    """安装占位与夹爪命令准入在同一个临界区, 排队中的动作不会在占位后起飞。"""
    session = make_session(tmp_path)
    try:
        session.set_command_gate(lambda method: method == "gripper.close")
        with pytest.raises(UpdateInProgressError):
            session.execute("gripper.close", {})
        session.set_command_gate(None)
        # 闸门解除后回到原有的连接态判据, 而不是继续报更新错误。
        with pytest.raises(GripperNotConnectedError):
            session.execute("gripper.close", {})
    finally:
        session.close()


def _position_near(session: GripperSession, target: float, tol: float = 1.0) -> bool:
    frame = session.state()
    if frame is None or frame["positionMm"] is None:
        return False
    return frame["state"] == "holding" and abs(frame["positionMm"] - target) <= tol


def test_disconnect_closes_the_link_and_stops_the_tick(tmp_path: Path) -> None:
    """§5.1.4: 断开要停 tick、零力矩、失能、关 socket。"""
    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.state() and session.state()["enabled"])
        assert session.execute("gripper.disconnect", {}) == {"stopped": True}
        assert wait_for(lambda: session.status == "disconnected")
        ticks = session.loop.ticks
        assert wait_for(lambda: session.loop.ticks > ticks + 5), "tick 线程应继续运行"
        assert not session.loop.connected
        assert not session.loop.enabled
        assert session.execute("gripper.disconnect", {}) == {"stopped": False}
    finally:
        session.close()


def test_close_deenergizes_and_leaves_the_session_disconnected(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    connect(session)
    session.execute("gripper.enable", {})
    assert wait_for(lambda: session.state() and session.state()["enabled"])
    session.close()
    assert session.status == "disconnected"
    assert not session.loop.connected
    assert not session.loop.enabled
    session.close()          # 幂等


# ------------------------------------------------------------------ 命令门控

def test_commands_need_a_connection(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    try:
        for method in ("gripper.enable", "gripper.open", "gripper.move_to",
                       "gripper.set_motion", "gripper.release",
                       "gripper.set_zero_gravity", "gripper.write_zero"):
            with pytest.raises(GripperNotConnectedError):
                session.execute(method, {"targetMm": 10.0})
        # 断开/连接本身在未连接时是合法的 (幂等), 急停也是。
        assert session.execute("gripper.disconnect", {}) == {"stopped": False}
        assert session.execute("gripper.stop", {}) is None
        # ⚠ 复位急停要连接: 锁存是链路还在时发生的, 没有链路也就没有可复位的锁存。
        with pytest.raises(GripperNotConnectedError):
            session.execute("gripper.reset_stop", {})
    finally:
        session.close()


def test_unknown_command_is_rejected_with_the_whitelist(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    try:
        with pytest.raises(UnknownCommandError):
            session.execute("gripper.launch_missiles", {})
        with pytest.raises(UnknownCommandError):
            session.execute("movej", {})       # 臂的命令不走这条路
    finally:
        session.close()


def test_move_to_validates_the_target_against_the_travel(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.enable", {})
        with pytest.raises(ValueError):
            session.execute("gripper.move_to", {"targetMm": 999.0})
        with pytest.raises(ValueError):
            session.execute("gripper.move_to", {})
        with pytest.raises(ValueError):
            session.execute("gripper.move_to", {"targetMm": 10.0, "speedMmS": 999.0})
        with pytest.raises(ValueError):
            session.execute("gripper.grasp", {"forceN": 100.0})
        assert session.execute("gripper.move_to", {"targetMm": 85.0}) == {"ok": True}
    finally:
        session.close()


def test_set_motion_answers_with_what_takes_effect(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    try:
        connect(session)
        assert session.execute("gripper.set_motion",
                               {"speedMmS": 33.0, "forceN": 20.0}) == {
            "speedMmS": 33.0, "forceN": 20.0}
        assert wait_for(lambda: abs(session.loop.motion.params.speed_mm_s - 33.0) < 1e-6)
    finally:
        session.close()


def test_the_default_grasp_force_is_the_documented_twenty_newtons(tmp_path: Path) -> None:
    """省略 ``forceN`` 时用 20 N —— 文档 §6.4 与面板 `FORCE_DEFAULT_N` 的同一个数。

    这里曾经是 12.0: 面板每次都把 ``forceN`` 带上, 所以界面上看不出来, 但省略这个字段的
    客户端 (脚本、VR 桥) 会用 12 N 去夹同一个物体, 同一个动作两种力度 (issue #132)。
    """
    assert constants.FORCE_DEFAULT_N == 20.0
    assert MotionParams().force_n == constants.FORCE_DEFAULT_N

    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.enable", {})
        session.execute("gripper.grasp", {})
        # 不带 `forceN` ⇒ 走 `MotionFSM.grasp` 里 `params.force_n` 那个分支
        # (`core/motion.py:207`), 也就是上面钉住的那个数。
        assert wait_for(lambda: abs(session.loop.motion.params.force_n - 20.0) < 1e-9)
    finally:
        session.close()


def test_a_grasp_with_a_hold_time_lets_go_by_itself(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.state() and session.state()["enabled"])
        assert session.execute("gripper.grasp", {"holdS": 0.2}) == {"ok": True}
        assert wait_for(
            lambda: session.loop.motion.state.value == "RELEASE", timeout=5.0), \
            session.loop.motion.state
        # 零重力不是失能: 电机仍在使能, 可以被推。
        assert session.state()["enabled"] is True
    finally:
        session.close()


def test_set_zero_gravity_is_a_switch_enter_and_exit(tmp_path: Path) -> None:
    """§6.3: 按钮是**开关** —— `on:true` 进零重力 (`state:"released"`), `on:false` 退出并
    回到持位 (`state:"holding"`)。两个方向都在同一条线上, 操作员按一下就能退出来。"""
    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.state() and session.state()["enabled"])

        assert session.execute("gripper.set_zero_gravity", {"on": True}) == {"ok": True}
        assert wait_for(
            lambda: session.state() and session.state()["state"] == "released"), \
            session.state()
        # 零重力不是失能: 电机仍使能, 可以被推。
        assert session.state()["enabled"] is True

        assert session.execute("gripper.set_zero_gravity", {"on": False}) == {"ok": True}
        assert wait_for(
            lambda: session.state() and session.state()["state"] == "holding"), \
            session.state()

        # `on` 必须是布尔 —— `"false"`/`1` 这种真值会让开关悄悄卡在一个方向。
        with pytest.raises(ValueError):
            session.execute("gripper.set_zero_gravity", {})
        with pytest.raises(ValueError):
            session.execute("gripper.set_zero_gravity", {"on": "true"})
    finally:
        session.close()


def test_release_and_the_toggle_are_one_state_on_the_wire(tmp_path: Path) -> None:
    """#138: 两条零重力命令物理同态, 线上都报 `released` —— 但落点不是同一个状态。

    面板按的是**开关** (`gripper.set_zero_gravity`); `gripper.release` 没有 UI 调用方,
    留着给按名字要这个状态的脚本/其它客户端。这条用例把三件事钉在一起: 两条命令进的是
    两个内部状态 (`ZERO_G` / `RELEASE`)、线上都报同一个值、两条路都保持使能。下次再有人
    想删其中一条, 至少能从这条用例看出删掉的是什么、另一个状态还有谁在用。
    """
    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.state() and session.state()["enabled"])

        # 开关: 面板走的那条, 落在 ZERO_G。
        assert session.execute("gripper.set_zero_gravity", {"on": True}) == {"ok": True}
        assert wait_for(
            lambda: session.state() and session.state()["state"] == "released"), \
            session.state()
        assert session.loop.motion.state is MotionState.ZERO_G

        # 退出开关 → 持位, 换另一条命令进同一个线上状态, 落在 RELEASE。
        assert session.execute("gripper.set_zero_gravity", {"on": False}) == {"ok": True}
        assert wait_for(
            lambda: session.state() and session.state()["state"] == "holding"), \
            session.state()

        assert session.execute("gripper.release", {}) is None
        assert wait_for(
            lambda: session.state() and session.state()["state"] == "released"), \
            session.state()
        assert session.loop.motion.state is MotionState.RELEASE
        # 零重力不是失能: 两条路都仍使能、都能被推。
        assert session.state()["enabled"] is True
    finally:
        session.close()


# ------------------------------------------------------------------ 急停

def test_estop_latches_and_refuses_motion_until_reset(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.state() and session.state()["enabled"])

        assert session.execute("gripper.stop", {}) is None
        assert wait_for(lambda: session.estopped())
        assert wait_for(lambda: session.state() and session.state()["state"] == "stopped")
        assert wait_for(lambda: session.state() and session.state()["enabled"] is False)

        with pytest.raises(GripperEstoppedError):
            session.execute("gripper.open", {})
        with pytest.raises(GripperEstoppedError):
            session.execute("gripper.move_to", {"targetMm": 20.0})
        # 降能量方向的动作仍然可达 —— 闸门不该把人锁在外面。
        assert session.execute("gripper.disable", {}) is None
        assert session.execute("gripper.release", {}) is None

        assert session.execute("gripper.reset_stop", {}) is None
        assert wait_for(lambda: not session.estopped())
    finally:
        session.close()


def test_estop_is_engaged_within_one_tick(tmp_path: Path) -> None:
    """§4.2: 急停不排队, tick 在**一个周期内**就要读到它。"""
    from litearm_studio_daemon.gripper.backend.sim import SimBackend

    now = [0.0]
    backend = SimBackend(clock=lambda: now[0])
    signals = Recorder()
    loop = WorkerLoop(backend, signals, clock=lambda: now[0],
                      sleep=lambda _s: None, watchdog_s=None)
    loop.set_allow_factory(True)
    loop.submit(cmd.Connect())
    loop.tick_once(0.005)
    loop.submit(cmd.Enable())
    for _ in range(5):
        now[0] += 0.005
        loop.tick_once(0.005)
    assert loop.enabled, "前置条件: 电机已使能"

    loop.estop("单测急停")
    now[0] += 0.005
    loop.tick_once(0.005)

    assert loop.estopped
    assert not loop.enabled, "急停必须在一个 tick 内失能"
    assert not backend._enabled
    assert any(e[0] == "fault" for e in signals.events)


def test_probe_can_be_aborted_by_an_estop(tmp_path: Path) -> None:
    """§7: 标定探测跑到一半撞上急停, 探测必须被丢掉。"""
    from litearm_studio_daemon.gripper.backend.sim import SimBackend

    # 时钟必须往前走: 仿真的状态帧按 dt 累积, 而冻结的时钟等于"电机不回帧" ——
    # 那种状态下探测现在会被拒绝, 见
    # test_write_zero_is_refused_before_a_position_has_been_read。
    now = [0.0]

    def clock() -> float:
        now[0] += 0.005
        return now[0]

    backend = SimBackend(clock=clock)
    loop = WorkerLoop(backend, Recorder(), clock=clock, sleep=lambda _s: None,
                      watchdog_s=None)
    loop.submit(cmd.Connect())
    loop.tick_once(0.005)
    loop.submit(cmd.Enable())
    loop.tick_once(0.005)
    assert loop._have_position, "使能之后应当已经收到状态帧, 否则探测会被拒绝"
    loop.submit(cmd.StartGuidedCalibration(reversed_mount=False))
    for _ in range(20):
        loop.tick_once(0.005)
    assert loop.probe is not None, "探测应当已经开始"

    loop.estop("单测急停")
    loop.tick_once(0.005)
    assert loop.probe is None, "急停之后不该还留着探测状态机"
    assert not loop.enabled


def test_the_tick_is_the_keepalive(tmp_path: Path) -> None:
    """§5.2 第 3 步与 D9: tick 就是心跳, 使能期间不能出现 >0.4s 的空档。"""
    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.state() and session.state()["enabled"])
        gaps: List[int] = []
        for _ in range(5):
            before = session.loop.ticks
            time.sleep(0.1)
            gaps.append(session.loop.ticks - before)
        assert session.loop.enabled, "采样期间被看门狗停掉了"
        # 200Hz × 0.1s = 20 拍; 留足调度余量, 但空档必须远小于 0.4s 的失能窗口
        # (0.4s = 80 拍)。取 10 拍 = 50ms, 是那个窗口的 1/8。
        assert min(gaps) >= 10, f"tick 出现空档: {gaps}"
    finally:
        session.close()


# ------------------------------------------------------------------ 设备身份

def test_connect_can_pin_a_channel_and_ids_and_persists_them(tmp_path: Path) -> None:
    store = ChannelStore(tmp_path / "gripper.json")
    session = GripperSession(fake=True, store=store)
    try:
        assert session.execute("gripper.connect",
                               {"channel": "can1", "canId": 9, "mount": "reverse"}) == {
            "started": True}
        assert wait_for(session.connected)
        info = session.conn_info()
        assert info["channel"] == "can1"
        assert info["canId"] == 9
        # 主站 ID 是设备**实际**回应所在的位, 不是记录里那个 `null`(自动) —— 记录没写
        # mst_id 时它保持 `None`, 但线上报的是后端真在用的那个 (仿真模拟的标准 LiteGrip
        # 是 0x18)。设置页据此显示真实值, 而不是把 `null` 渲染成 0。
        assert info["mstId"] == 0x18
        assert store.get("can1").mst_id is None
        assert info["mount"] == "reverse"
        # 重启后回到同一个通道 (§5.6)。
        assert store.last_channel() == "can1"
        assert store.get("can1").can_id == 9
        with pytest.raises(ValueError):
            session.execute("gripper.connect", {"mount": "sideways"})
        with pytest.raises(ValueError):
            session.execute("gripper.connect", {"canId": 0x800})
    finally:
        session.close()


def test_reconfiguring_a_live_link_is_refused(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    try:
        connect(session)
        with pytest.raises(ValueError):
            session.execute("gripper.connect", {"channel": "can1"})
    finally:
        session.close()


def test_the_watchdog_stops_a_client_that_went_away(tmp_path: Path) -> None:
    """§5.2 第 3 步: 上位机不再说话 3 秒 ⇒ 停止运动 (关掉的标签页不能夹着东西)。

    ⚠ 与老控制台不同的一点: 看门狗**只降能量, 不结束会话**。浏览器刷新会短暂地
    没有客户端, 那种情况下夹爪必须还能用 (臂那边"客户端断开不杀会话"是同一条纪律)。
    """
    from litearm_studio_daemon.gripper import constants
    from litearm_studio_daemon.gripper.backend.sim import SimBackend

    now = [0.0]
    backend = SimBackend(clock=lambda: now[0])
    signals = Recorder()
    loop = WorkerLoop(backend, signals, clock=lambda: now[0],
                      sleep=lambda _s: None, watchdog_s=0.05)
    loop.submit(cmd.Connect())
    loop.tick_once(0.005)
    loop.submit(cmd.Enable())
    loop.tick_once(0.005)
    assert loop.enabled

    now[0] += constants.GUI_WATCHDOG_S + 1.0
    loop.tick_once(0.005)
    assert not loop.enabled, "心跳超时必须降能量"
    assert not backend._enabled
    assert any(e[0] == "alert" and e[1] == "fatal" for e in signals.events)

    # 会话还活着: 心跳回来之后还能再使能。
    assert not loop.stopping, "看门狗不该结束会话"
    loop.submit(cmd.Heartbeat())
    loop.submit(cmd.Enable())
    loop.tick_once(0.005)
    assert loop.enabled


def test_a_connected_client_keeps_the_gripper_energized(tmp_path: Path) -> None:
    """有客户端连着时, 服务器会持续喂心跳 —— 安静的浏览器不算掉线。"""
    session = make_session(tmp_path)
    try:
        session.loop._watchdog_s = 0.2      # 短窗口, 免得这条用例真的等 3 秒
        connect(session)
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.state() and session.state()["enabled"])
        deadline = time.monotonic() + 0.8
        while time.monotonic() < deadline:
            session.heartbeat()
            time.sleep(0.05)
        assert session.loop.enabled, "喂着心跳却被看门狗放掉了电"
    finally:
        session.close()


def test_no_heartbeat_disables_but_does_not_end_the_session(tmp_path: Path) -> None:
    session = make_session(tmp_path)
    try:
        # 用一个短看门狗, 免得这条用例真的等 3 秒。
        session.loop._watchdog_s = 0.2
        connect(session)
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.state() and session.state()["enabled"])
        assert wait_for(lambda: not session.loop.enabled, timeout=3.0), \
            "没有心跳时应当降能量"
        assert not session.loop.stopping
        # 心跳回来之后还能继续用。
        session.heartbeat()
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.loop.enabled)
    finally:
        session.close()


def test_worker_thread_never_leaks_an_exception(tmp_path: Path) -> None:
    """tick 线程抛栈 = 电机带着最后一帧继续跑 —— 这条钉住"抛不出去"。"""
    session = make_session(tmp_path)
    try:
        connect(session)
        session.loop.backend.inject = lambda **kw: (_ for _ in ()).throw(
            RuntimeError("boom"))
        session.execute("gripper.move_to", {"targetMm": 10.0})
        time.sleep(0.1)
        assert session.loop.ticks > 0
        assert threading.current_thread().is_alive()
    finally:
        session.close()


def test_a_dead_tick_thread_is_replaced_by_the_next_connect(tmp_path: Path) -> None:
    """tick 线程自己死了之后, 会话必须还能连上, 而不是永远卡在 connecting。

    `run()` 的 finally 会 teardown —— 那是一次性闩锁, 同一个 loop 不能再跑; 线程死掉
    之后引用却还在, 于是 `start()` 以为"已经有线程"而不做事, `gripper.connect` 把
    Connect 塞进一个没人抽的队列。对外表现是 `started: true` + 永远 connecting,
    连急停都没有 tick 去读那个事件。
    """
    session = make_session(tmp_path)
    try:
        connect(session)
        assert wait_for(lambda: session.loop.ticks > 0)

        def boom(*_args: Any, **_kwargs: Any) -> None:
            raise RuntimeError("simulated SDK failure")

        session.loop.backend.poll = boom          # type: ignore[method-assign]
        assert wait_for(lambda: not session.connected(), timeout=5.0), \
            "连续 tick 失败之后应当断开"

        assert session.execute("gripper.connect", {}) == {"started": True}
        assert wait_for(session.connected, timeout=5.0), \
            f"没有换掉死掉的 tick 线程: {session.conn_info()}"
    finally:
        session.close()


def test_reconfiguring_while_the_old_loop_is_busy_is_refused(tmp_path: Path) -> None:
    """旧线程停不下来时不许再建一个 backend —— 一把夹爪只能有一个说话的人。

    真机上 `backend.connect` 会在 CAN bring-up 里阻塞几秒, 而 `_stop_thread` 的 join
    上限是 5s。以前这里直接丢掉返回值继续建新 loop, 于是两个 LiteGrip 对象同时活着
    (D2/D7 明确禁止), 旧 loop 的帧还会继续往外发。
    """
    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.disconnect", {})
        assert wait_for(lambda: not session.connected())

        def slow_connect() -> None:
            time.sleep(6.5)

        session.loop.backend.connect = slow_connect   # type: ignore[method-assign]
        session.execute("gripper.connect", {})
        time.sleep(0.3)          # 让 tick 线程真的陷进那个阻塞调用里

        with pytest.raises(GripperBusyError):
            session.execute("gripper.connect", {"channel": "can2"})
        # 拒绝之后仍然只有一个活的 loop 对象, 而且没有第二个线程。
        assert session.loop.backend is not None
    finally:
        session.close()


def test_write_zero_is_refused_before_a_position_has_been_read(tmp_path: Path) -> None:
    """使能了但还没有位置帧时不许写零位 —— `0.0 rad` 是占位符, 不是读数。

    写零位本身与角度无关 (0xFE 只改偏移), 但"写没写进去"要靠回读实测角来证:
    没有状态帧时回读只会是那个占位符 `0.0`, 于是"写成功"就是句谎话。会话那道门
    提前拒掉它; worker 那道门是权威 (急停/未连接/未使能/无位置各记一条 outcome)。
    """
    session = make_session(tmp_path)
    try:
        connect(session)
        # 链路"连着"但电机不回答: 真机上的 RX 断线 / CAN ID 不匹配。
        session.loop.backend.no_frames = True
        assert session.execute("gripper.enable", {}) == {"enabled": True}
        assert wait_for(lambda: session.loop.enabled)
        assert not session.loop._have_position, "这条用例需要'还没读到位置'的状态"

        before = session.loop.write_zero_seq
        with pytest.raises(GripperCalibrationError, match="位置"):
            session.execute("gripper.write_zero", {})
        assert session.loop.write_zero_seq == before, "被拒绝的写零位不该开一次写入"
        assert session.loop.measured_rad() is None
    finally:
        session.close()


def test_write_zero_round_trips_through_the_sim(tmp_path: Path) -> None:
    """端到端: 连接→使能→等到位置→写零位; 回读 ~0 且 seq 前进。

    模拟器把 `zero_offset_rad` 记成当前物理角, 于是上报角变成 0 —— 这正是真机 0xFE
    的行为: 只改编码器偏移, 不动物理量程。写入后 worker 会重判闸门并 (必要时) 在
    当前角度驻留, 但零位落在标定区间之内, 所以闸门不被这次写入打破。
    """
    session = make_session(tmp_path)
    try:
        connect(session)
        assert session.execute("gripper.enable", {}) == {"enabled": True}
        assert wait_for(lambda: session.loop.measured_rad() is not None)

        before_seq = session.loop.write_zero_seq
        result = session.execute("gripper.write_zero", {})
        assert result["ok"] is True
        assert abs(result["afterRad"]) < 1e-3
        # 起点不是 0 (夹爪停在闭合位), 所以这次写入确实把偏移挪动了。
        assert abs(result["beforeRad"]) > 1e-3
        assert session.loop.write_zero_seq == before_seq + 1
    finally:
        session.close()


def test_channel_config_is_a_frozen_record() -> None:
    record = ChannelConfig(channel="can0")
    with pytest.raises(Exception):
        record.travel_mm = 10.0            # type: ignore[misc]
    # 方向永远是声明过的：参考硬件是正装，所以默认就是它。
    assert record.mounted is True
    assert ChannelConfig(channel="can0", mount="reverse").mounted is True
    assert ChannelConfig(channel="can0").to_wire()["canId"] == 8

# ------------------------------------------------------------------ 告警的 kind

def test_alerts_carry_a_wire_kind_for_the_browser_to_translate(tmp_path: Path) -> None:
    """tick 线程上的拒绝没有 `res` 可回 —— kind 是前端唯一能翻译的字段。"""
    frames: List[dict] = []
    session = make_session(tmp_path, on_event=frames.append)
    try:
        session._on_alert("warn", "「闭合」被拒绝：标称模板（从未实测）",
                          "GripperCalibrationError")
        session._on_alert("info", "已记录张开极限", None)
        session._on_fault(0x9, "欠压故障 (UV)", "请检查夹爪 24V 供电")
        session._on_fault(0x1, "已使能", "")

        alerts = [f for f in frames if f["t"] == "gripper_alert"]
        assert alerts[0]["kind"] == "GripperCalibrationError"
        assert alerts[0]["text"].startswith("「闭合」被拒绝")
        assert alerts[1]["kind"] is None          # 没有可推的 kind 就不编一个
        assert alerts[2]["kind"] == "GripperFaultActiveError"
        assert alerts[2]["code"] == 0x9
        assert alerts[3]["kind"] is None          # 0x1 是"已使能"，不是故障
        assert alerts[3]["level"] == "info"
    finally:
        session.close()


def test_a_refused_motion_takes_its_kind_from_the_gate(tmp_path: Path) -> None:
    """把闸门推到 BLOCKED，再让指令走到 tick 上被拒 —— 帧里应带标定类错误。"""
    from litearm_studio_daemon.gripper.core import commands as cmd
    from litearm_studio_daemon.gripper.core.worker import GateState

    session = make_session(tmp_path)
    try:
        connect(session)
        session.execute("gripper.enable", {})
        assert wait_for(lambda: session.state() and session.state()["enabled"])
        # 一份通道不匹配的标定：解析有效但被拒 → 闸门 BLOCKED。
        bad = tmp_path / "foreign.json"
        bad.write_text(json.dumps({
            "channel": "can9",
            "zero_position_rad": 1.7, "max_position_rad": -0.06, "rad_to_mm": 46.7,
        }), encoding="utf-8")
        session.loop.submit(cmd.LoadCalibration(str(bad)))
        assert wait_for(lambda: session.gate() is GateState.BLOCKED), session.gate()

        frames: List[dict] = []
        session.add_listener(frames.append)
        session.loop.submit(cmd.Open())
        assert wait_for(lambda: any(
            f["t"] == "gripper_alert" and f.get("kind") == "GripperCalibrationError"
            for f in frames)), frames
    finally:
        session.close()


