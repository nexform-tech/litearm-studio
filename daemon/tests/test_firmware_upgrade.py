"""固件升级（USB DFU）单测 —— 镜像判据、流水线相位，以及两条"不这样必坏"的闸。

全部跑在假件上（`dfu.fake.FakeEngine` + SDK 的 `FakeTransport`）：**不碰硬件、
不需要 pyusb**。真机验收是另一回事（判据见 `daemon/README.md` 的「固件升级」一节）——
板子烧一次要人在场、臂要有支撑，不能当成日常回归。

⚠ 两条闸是本文件的重点，它们各自都能让功能"看起来能用但必坏"：

* **升级期间必须压住断线自愈** —— 设备从 CDC 消失是我们主动交出去的，自愈线程
  会去跟烧录器抢同一个 USB 设备；
* **失败也必须把设备拉出 DFU** —— 留在 bootloader 里的板子看起来就是"坏了"。
"""
from __future__ import annotations

import base64
import threading
import time
from types import SimpleNamespace

import pytest

import litearm

from litearm_studio_daemon import dfu
from litearm_studio_daemon.dfu import fake as fake_engine
from litearm_studio_daemon.errors import (
    FirmwareUpgradeError,
    UpgradeBusyError,
)
from litearm_studio_daemon.session import (
    KEEP_INSPECTED_IMAGES,
    SESSION_FREE_COMMANDS,
    Session,
)


# ------------------------------------------------------------------ 造一份镜像

def _rec(off: int, typ: int, data: bytes) -> str:
    body = bytes([len(data), (off >> 8) & 0xFF, off & 0xFF, typ]) + data
    return ":" + (body + bytes([(-sum(body)) & 0xFF])).hex().upper()


def _ext(upper16: int) -> str:
    return _rec(0, 0x04, bytes([(upper16 >> 8) & 0xFF, upper16 & 0xFF]))


def make_hex(payload: bytes = b"Litearm1.9.0-7J\x00\x00\x00\x00",
             base_hi: int = 0x0800, extra: str = "") -> str:
    """一份起于应用基址的最小合法 Intel HEX（`extra` 用来追加别的地址段）。"""
    lines = [_ext(base_hi)]
    for off in range(0, len(payload), 16):
        lines.append(_rec(off & 0xFFFF, 0x00, payload[off:off + 16]))
    if extra:
        lines.append(extra)
    lines.append(":00000001FF")
    return "\n".join(lines) + "\n"


def b64(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


def _wait(pred, timeout: float = 20.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(0.02)
    return False


class _NoEngine:
    """`available()` 为假的引擎 —— 模拟"没装 pyusb / 没有 libusb"。"""

    def available(self) -> bool:
        return False

    def backend_status(self) -> str:
        return "未安装 pyusb (pip install pyusb)"

    def find_device(self):
        return None

    def DfuDevice(self, dev=None, transfer_size=None):  # noqa: N802
        raise AssertionError("引擎不可用时不该被调用")


@pytest.fixture
def engine():
    return fake_engine.FakeEngine(steps=3)


@pytest.fixture
def session(engine):
    """已连上的假会话，升级用注入的假引擎。"""
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05,
                dfu_engine=engine)
    assert s.connect() is True
    assert _wait(lambda: s.connected), f"假会话没连上: {s.arm_info()}"
    try:
        yield s
    finally:
        s.close()


def _inspect(s: Session, text: str = None, name: str = "fw.hex") -> dict:
    return s.execute("firmware_inspect", {"name": name, "data": b64(text or make_hex())})


# ================================================================== 镜像判据
# 这一组不需要会话 —— `image.inspect` 是纯函数，判据在这里钉死。

def test_a_valid_hex_image_is_summarized_and_32b_aligned() -> None:
    blob, s = dfu.inspect("fw.hex", make_hex().encode())
    assert s.base == dfu.APP_BASE
    assert s.format == "hex"
    assert s.version == "Litearm1.9.0-7J"
    assert s.version_note == ""
    assert len(blob) % 32 == 0, "长度必须补齐到 H7 flash word —— 否则会二次编程坏 ECC"


def test_a_bare_bin_is_accepted_at_the_app_base_and_padded() -> None:
    blob, s = dfu.inspect("fw.bin", b"\x01" * 100)
    assert s.base == dfu.APP_BASE and s.format == "bin"
    assert len(blob) == 128 and len(blob) % 32 == 0
    # 裸 bin 里没有版本串 —— 提取不到是**正常**的，但要说清原因。
    assert s.version is None and "未找到" in s.version_note


@pytest.mark.parametrize("text,reason", [
    # 起于 0x08020000：应用只能烧到 0x08000000
    (_ext(0x0802) + "\n" + _rec(0, 0x00, b"\xAA" * 8) + "\n:00000001FF\n",
     "image_not_at_app_base"),
    # 起于基址但伸进受保护区 (扇区 6 许可证 / 扇区 7 标定)
    (_ext(0x0800) + "\n" + _rec(0, 0x00, b"\xAA" * 8) + "\n"
     + _ext(0x080C) + "\n" + _rec(0, 0x00, b"\xBB" * 8) + "\n:00000001FF\n",
     "image_covers_protected"),
    # 起于基址但越出 1MB
    (_ext(0x0800) + "\n" + _rec(0, 0x00, b"\xAA" * 8) + "\n"
     + _ext(0x0810) + "\n" + _rec(0, 0x00, b"\xBB" * 8) + "\n:00000001FF\n",
     "image_too_large"),
    ("这不是 HEX，也不是 bin\n", "image_unreadable"),
])
def test_unusable_images_are_rejected_with_a_reason(text: str, reason: str) -> None:
    """短码是**界面的判据** —— 文案要分中英文，所以不能靠异常消息选。"""
    with pytest.raises(dfu.ImageError) as ei:
        dfu.inspect("fw.hex", text.encode())
    assert ei.value.reason == reason


def test_the_protected_span_is_rejected_even_when_it_is_the_whole_image() -> None:
    """整份镜像落在受保护区 ⇒ 先撞"基址不对"。两条拦法都对，重点是**不许放过**。"""
    text = _ext(0x080C) + "\n" + _rec(0, 0x00, b"\xAA" * 8) + "\n:00000001FF\n"
    with pytest.raises(dfu.ImageError) as ei:
        dfu.inspect("fw.hex", text.encode())
    assert ei.value.reason in ("image_covers_protected", "image_not_at_app_base")


# ================================================================== 校验命令

def test_inspect_returns_a_token_and_works_without_an_arm_session() -> None:
    """`firmware_inspect` 是**会话无关**的：DFU 期间没有会话，校验仍要能用。"""
    s = Session(fake=True, dfu_engine=fake_engine.FakeEngine())
    try:
        assert "firmware_inspect" in SESSION_FREE_COMMANDS
        out = _inspect(s)                      # 没 connect()
        assert out["token"] and out["base"] == dfu.APP_BASE
        assert out["version"] == "Litearm1.9.0-7J"
        assert len(out["sha256"]) == 64
    finally:
        s.close()


def test_inspect_rejects_bad_base64_and_oversized_payloads(session) -> None:
    with pytest.raises(dfu.ImageError) as ei:
        session.execute("firmware_inspect", {"name": "fw.hex", "data": "!!!not base64!!!"})
    assert ei.value.reason == "image_unreadable"

    with pytest.raises(dfu.ImageError) as ei:
        session.execute("firmware_inspect",
                        {"name": "fw.hex", "data": "A" * (4 * 1024 * 1024 + 4)})
    assert ei.value.reason == "image_too_large"


def test_only_the_last_few_inspected_images_are_kept(session) -> None:
    """上传一份几 MB 的文件不便宜 —— 留几份供"选错了再退回去"，但不许无限攒。"""
    tokens = [_inspect(session, make_hex(base_hi=0x0800))["token"]
              for _ in range(KEEP_INSPECTED_IMAGES + 1)]
    assert len(session._images) == KEEP_INSPECTED_IMAGES
    assert tokens[0] not in session._images


# ================================================================== 开始升级的闸

def test_upgrading_without_confirm_is_refused_before_any_hardware_action(session) -> None:
    token = _inspect(session)["token"]
    with pytest.raises(FirmwareUpgradeError) as ei:
        session.execute("firmware_upgrade", {"token": token})
    assert ei.value.reason == "confirm_required"
    assert session.connected and not session._upgrading


def test_upgrading_an_unknown_token_is_refused(session) -> None:
    with pytest.raises(FirmwareUpgradeError) as ei:
        session.execute("firmware_upgrade", {"token": "nope", "confirm": True})
    assert ei.value.reason == "image_unreadable"
    # 校验失败必须放掉准入时占的 pending, 否则后续升级会被误判成"正在跑"。
    assert session.firmware_running() is False


def test_firmware_upgrade_reserves_the_running_gate_before_validation(
        session, monkeypatch) -> None:
    """安装闸门读 safety 时, 正在校验/枚举 USB 的升级也必须算"在跑"。"""
    started = threading.Event()
    release = threading.Event()

    def slow_begin(arm, params):
        started.set()
        release.wait(5.0)
        return {"ok": True}

    monkeypatch.setattr(session, "_begin_upgrade", slow_begin)
    worker = threading.Thread(target=lambda: session.execute("firmware_upgrade", {}))
    worker.start()
    try:
        assert started.wait(2.0)
        assert session.firmware_running() is True
        # 同一窗口里的第二条升级请求要当场被拒。
        with pytest.raises(UpgradeBusyError):
            session.execute("firmware_upgrade", {})
    finally:
        release.set()
        worker.join(5.0)
    assert session.firmware_running() is False


def test_upgrading_without_an_engine_is_refused_before_entering_dfu() -> None:
    """⚠ 必须在**任何硬件动作之前**说清缺什么：等跳进 DFU 才发现没引擎,
    板子已经停在 bootloader 里了, 那种失败最难收场。"""
    s = Session(fake=True, dfu_engine=_NoEngine())
    try:
        assert s.connect() is True and _wait(lambda: s.connected)
        token = _inspect(s)["token"]
        with pytest.raises(FirmwareUpgradeError) as ei:
            s.execute("firmware_upgrade", {"token": token, "confirm": True})
        assert ei.value.reason == "engine_unavailable"
        assert s.connected is True, "拒绝之后会话必须原样可用"
        assert s._upgrading is False
    finally:
        s.close()


def test_upgrading_needs_a_session_or_a_board_in_dfu() -> None:
    """没有会话**也**没有 DFU 设备 ⇒ 拒绝 —— 那是普通的"请先连接设备"。"""
    s = Session(fake=True, dfu_engine=fake_engine.FakeEngine(present=False))
    try:
        with pytest.raises(Exception) as ei:
            s.execute("firmware_upgrade", {"token": "x", "confirm": True})
        assert type(ei.value).__name__ == "NotConnectedCommandError"
        assert ei.value.reason == "no_session"
    finally:
        s.close()


# ================================================================== 流水线（假件）

def test_a_full_fake_upgrade_walks_every_phase_and_comes_back(session, engine) -> None:
    frames = []
    session.add_listener(frames.append)
    token = _inspect(session)["token"]

    started = session.execute("firmware_upgrade", {"token": token, "confirm": True})
    job = started["job"]
    assert _wait(lambda: any(f.get("t") == "firmware_result" for f in frames))

    phases = [f["phase"] for f in frames if f.get("t") == "firmware_progress"]
    assert phases[0] == dfu.PHASE_VALIDATE
    assert phases[1] == dfu.PHASE_DISARM
    assert phases[2] == dfu.PHASE_ENTER_DFU
    assert phases[3] == dfu.PHASE_WAIT_DFU
    assert phases[-3:] == [dfu.PHASE_DETACH, dfu.PHASE_RECONNECT, dfu.PHASE_DONE]

    result = [f for f in frames if f.get("t") == "firmware_result"][-1]
    assert result["ok"] is True, result
    assert result["job"] == job
    assert result["port"] == "fake"
    # 烧的正是上传的那一份，而且引擎拿到的是"覆盖即拒"的默认策略。
    assert engine.last.written is not None
    assert engine.last.policy == "abort"
    assert engine.last.left is True, "烧完必须让设备离开 DFU"
    # 会话接回来了 —— 新 Arm，不是原来那个（旧的已进终态）。
    assert session.connected is True
    assert session._upgrading is False
    assert session.arm_info()["status"] == "connected"


def test_progress_frames_carry_the_job_id_and_a_size(session) -> None:
    frames = []
    session.add_listener(frames.append)
    token = _inspect(session)["token"]
    job = session.execute("firmware_upgrade",
                          {"token": token, "confirm": True})["job"]
    assert _wait(lambda: any(f.get("t") == "firmware_result" for f in frames))
    progress = [f for f in frames if f.get("t") == "firmware_progress"]
    assert all(f["job"] == job for f in progress)
    writing = [f for f in progress if f["phase"] == dfu.PHASE_FLASH and f["total"]]
    assert writing and writing[-1]["done"] == writing[-1]["total"]


def test_a_flash_failure_is_reported_and_the_device_is_detached() -> None:
    """引擎报错 ⇒ 结果里带短码, 而且**仍然把设备拉出 DFU**。"""
    engine = fake_engine.FakeEngine(steps=2, fail="flash")
    s = Session(fake=True, dfu_engine=engine)
    try:
        assert s.connect() is True and _wait(lambda: s.connected)
        frames = []
        s.add_listener(frames.append)
        token = _inspect(s)["token"]
        s.execute("firmware_upgrade", {"token": token, "confirm": True})
        assert _wait(lambda: any(f.get("t") == "firmware_result" for f in frames))
        result = [f for f in frames if f.get("t") == "firmware_result"][-1]
        assert result["ok"] is False
        assert result["reason"] == "flash_failed"
        assert engine.last.left is True, "失败的板子不许留在 bootloader 里"
    finally:
        s.close()


def test_a_version_mismatch_is_a_warning_not_a_failure(session) -> None:
    """读回校验已经过了 ⇒ 镜像确实写进去了。版本对不上要让人看见, 但不是"升级失败"。"""
    frames = []
    session.add_listener(frames.append)
    # 假设备复位后报 Litearm1.8.0-7J，而镜像里写的是 1.9.0。
    token = _inspect(session, make_hex(b"Litearm1.9.0-7J\x00\x00\x00\x00"))["token"]
    session.execute("firmware_upgrade", {"token": token, "confirm": True})
    assert _wait(lambda: any(f.get("t") == "firmware_result" for f in frames))
    result = [f for f in frames if f.get("t") == "firmware_result"][-1]
    assert result["ok"] is True
    assert "1.9.0" in result["warning"] and "1.8.0" in result["warning"]


# ================================================================== 两条闸

def test_commands_are_refused_while_upgrading(session) -> None:
    """升级把设备交出去了 —— 别的命令要**当场**被拒，而不是排队等一条早已终态的会话。"""
    session._upgrading = True
    try:
        with pytest.raises(UpgradeBusyError):
            session.execute("get_tcp", {})
        with pytest.raises(UpgradeBusyError):
            session.execute("firmware_upgrade", {"token": "x", "confirm": True})
        # 会话无关的几条仍然可用 —— 否则界面连"取消"都点不到。
        assert session.execute("firmware_status", {})["job"] is None
        assert session.execute("firmware_cancel", {})["cancelled"] is True
    finally:
        session._upgrading = False


def test_link_loss_during_an_upgrade_never_starts_self_healing(session) -> None:
    """⚠ 本功能最容易踩的一处。

    设备从 CDC 消失是**我们主动交出去的**。这时起自愈线程去重连，会跟烧录器抢
    同一个 USB 设备，升级必然随机失败 —— 而且现场表现为"偶发"。
    """
    session._upgrading = True
    session._status = "upgrading"           # 与 `_begin_upgrade` 落的状态一致
    arm = session._arm
    try:
        arm._tr.dfu_gone = True                # 桩: 读写都抛 TransportError
        assert session._note_link_lost(arm, "设备消失") is False
        assert session._recovering is False
        assert session._recover_thread is None
        assert session.arm_info()["status"] == "upgrading"
    finally:
        session._upgrading = False
        session._status = "connected"


def test_cancel_before_the_flash_stops_the_pipeline() -> None:
    """取消在相位之间生效 —— 用真流水线验，不靠 `_cancel_upgrade` 的返回值。"""
    engine = fake_engine.FakeEngine(steps=2, step_delay=0.05)
    s = Session(fake=True, dfu_engine=engine)
    try:
        assert s.connect() is True and _wait(lambda: s.connected)
        frames = []
        s.add_listener(frames.append)
        token = _inspect(s)["token"]
        # 一开跑就取消 —— 引擎的 step_delay 让"进 DFU 之前"这个窗口足够宽。
        s.execute("firmware_upgrade", {"token": token, "confirm": True})
        assert s.execute("firmware_cancel", {})["cancelled"] is True
        assert _wait(lambda: any(f.get("t") == "firmware_result" for f in frames))
        result = [f for f in frames if f.get("t") == "firmware_result"][-1]
        # 要么在相位之间被取消，要么已经快到来不及 —— 两者都必须是"没烧"或"烧成功"，
        # 绝不能出现"取消了但结果说成功却什么都没写"。
        assert result["ok"] is False
        assert result["reason"] == "cancelled"
    finally:
        s.close()


def test_status_says_whether_the_job_is_still_running(session) -> None:
    """界面靠 `running` 区分"这次还在跑"与"上一次已经结束"。

    ⚠ 两者都带着最后一条进度的相位（结束那次是 `done`）。少了这个字段，页面重开时
    会看到"升级进行中 · 完成"这种自相矛盾的话 —— 这不是文案问题，是状态不足。
    """
    assert session.execute("firmware_status", {})["running"] is False

    session._upgrade_job = "fw-test"
    session._upgrade_progress = {"phase": "done", "done": 0, "total": 0, "detail": ""}
    session._upgrade_result = {"job": "fw-test", "ok": True}
    try:
        assert session.execute("firmware_status", {})["running"] is False   # 已结束
        session._upgrading = True
        assert session.execute("firmware_status", {})["running"] is True    # 还在跑
    finally:
        session._upgrading = False
        session._upgrade_job = None
        session._upgrade_progress = None
        session._upgrade_result = None


def test_status_reports_the_engine_so_the_ui_can_warn_early() -> None:
    s = Session(fake=True, dfu_engine=_NoEngine())
    try:
        st = s.execute("firmware_status", {})
        assert st["engineReady"] is False and "pyusb" in st["engine"]
    finally:
        s.close()


# ================================================================== 存在 ≠ 可用

def test_waiting_tolerates_a_device_that_is_not_openable_yet() -> None:
    """⚠ 真机演练抓到的竞态：**设备存在 ≠ 设备可用**。

    设备一 attach，内核先建出 `/dev/bus/usb/...`（默认 `root:root 0644`），udev
    **随后才** chmod 成 0666。pyusb 靠 sysfs 枚举，在这个窗口里已经 `find_device()`
    得到它 —— 于是 `open()` 拿到 `[Errno 13] Access denied`。

    只等"枚举出来"就会把这几十毫秒的窗口当成故障。这里钉住"继续等，然后成功"。
    """
    engine = fake_engine.FakeEngine(steps=2, deny_open_times=2)
    s = Session(fake=True, dfu_engine=engine)
    try:
        assert s.connect() is True and _wait(lambda: s.connected)
        frames = []
        s.add_listener(frames.append)
        token = _inspect(s)["token"]
        s.execute("firmware_upgrade", {"token": token, "confirm": True})
        assert _wait(lambda: any(f.get("t") == "firmware_result" for f in frames))
        result = [f for f in frames if f.get("t") == "firmware_result"][-1]
        assert result["ok"] is True, result
        # 前两次创建出来的设备被拒绝（模拟节点还没 chmod 好），第三次才开成功 ——
        # 所以"造了 3 个"正是"它等过、而不是一撞到 EACCES 就放弃"的证据。
        assert engine.devices_made == 3, engine.devices_made
        assert engine.last.left is True
    finally:
        s.close()


def test_a_device_the_user_cannot_open_is_named_as_a_permission_problem(
        monkeypatch) -> None:
    """一直打不开 ⇒ 短码要是 `dfu_permission_denied`，不是笼统的 `flash_failed`。

    判据必须是 `errno`（引擎把 libusb 的 `USBError` 包成了 `DfuError`），不是消息文本
    —— 操作员看到"没权限"才会去加 udev 规则，看到"烧录失败"只会重试。
    """
    from litearm_studio_daemon import session as session_mod

    monkeypatch.setattr(session_mod, "DFU_APPEAR_TIMEOUT_S", 0.5)
    engine = fake_engine.FakeEngine(steps=2, deny_open_times=10 ** 6)
    s = Session(fake=True, dfu_engine=engine)
    try:
        assert s.connect() is True and _wait(lambda: s.connected)
        frames = []
        s.add_listener(frames.append)
        token = _inspect(s)["token"]
        s.execute("firmware_upgrade", {"token": token, "confirm": True})
        assert _wait(lambda: any(f.get("t") == "firmware_result" for f in frames))
        result = [f for f in frames if f.get("t") == "firmware_result"][-1]
        assert result["ok"] is False
        assert result["reason"] == "dfu_permission_denied", result
    finally:
        s.close()


def test_a_non_permission_open_failure_is_not_reported_as_absent() -> None:
    """别的错要**照原样抛**，不许被并进"没等到设备" —— 那会把真故障藏起来。"""

    class _Broken:
        def available(self):
            return True

        def backend_status(self):
            return "假件"

        def find_device(self):
            return object()

        def DfuDevice(self, dev=None, transfer_size=None):
            raise ValueError("别的错")

    s = Session(fake=True, dfu_engine=_Broken())
    try:
        s._upgrading = True
        with pytest.raises(ValueError, match="别的错"):
            s._dfu_wait(lambda: False)
    finally:
        s._upgrading = False
        s.close()


# ================================================================== 板子已在 DFU 里
# 这一组是 issue #152 的那条路：板子停在 ROM bootloader 里（串口不枚举 ⇒ 永远
# "连不上"）, 而升级又要求先连上 —— 死循环。两件事各自钉住:
#   **看得出来**（`dfuStatus.present` 与给操作员的那句话）,
#   **救得回来**（从 `flash` 起跑、跳过 disarm/enter_dfu）。

def test_status_says_a_board_is_sitting_in_the_bootloader() -> None:
    """`present` 与 `engineReady` 是两件事: 前者是"板子在不在", 后者是"能不能烧"。"""
    s = Session(fake=True, dfu_engine=fake_engine.FakeEngine(present=True))
    try:
        st = s.execute("firmware_status", {})
        assert st["dfuPresent"] is True and st["engineReady"] is True
        # 还得说清是**哪一块** —— 这台机器上可能不止一块 STM32, 操作员要能核对。
        assert st["dfuLocation"] == "1-3"
    finally:
        s.close()

    s = Session(fake=True, dfu_engine=fake_engine.FakeEngine(present=False))
    try:
        st = s.execute("firmware_status", {})
        assert st["dfuPresent"] is False and st["dfuLocation"] == ""
    finally:
        s.close()

    # 引擎都不可用时无从枚举 —— `present` 是 False（"不知道"在这一点上等于"不在"),
    # 但说"缺什么"的仍是 `engineReady` / `engine`，不能让操作员以为板子不在。
    s = Session(fake=True, dfu_engine=_NoEngine())
    try:
        st = s.execute("firmware_status", {})
        assert st["dfuPresent"] is False and st["engineReady"] is False
        assert st["dfuLocation"] == ""
        assert "pyusb" in st["engine"]
    finally:
        s.close()


def test_device_location_names_the_physical_socket() -> None:
    """`location` 的用途只有一个: 让操作员核对"是不是我插的那块板子"。

    ⚠ 所以它必须是**插在哪儿**（总线 + 端口链, 换个插口就变), 而不是"这次枚举成几号"
      (`address` 每次重枚举都变, 对不上人眼看见的东西)。
    ⚠ 只用枚举时白拿的字段: 读字符串描述符会发 `GET_DESCRIPTOR`, 而那条路上多打一次
      就会把 DFU 设备的状态搞乱（见 `engine` 的实测教训）。
    """

    class _Dev:
        def __init__(self, **kw) -> None:
            for key, value in kw.items():
                setattr(self, key, value)

    assert dfu.device_location(_Dev(bus=1, port_numbers=(3, 2))) == "1-3.2"
    assert dfu.device_location(_Dev(bus=1, port_number=4)) == "1-4"
    # 只有总线号也是可核对的信息（比编一个假的端口号诚实）。
    assert dfu.device_location(_Dev(bus=2)) == "2"
    # 端口链里有读不懂的项 ⇒ 退到单跳, 而不是报一个半截的链。
    assert dfu.device_location(_Dev(bus=1, port_numbers=(3, None), port_number=7)) == "1-7"
    # 拿不到总线号 ⇒ 说不出可核对的位置, 回空串（界面据此只显示"检测到一块"）。
    assert dfu.device_location(_Dev(port_number=4)) == ""
    assert dfu.device_location(None) == ""


def test_a_normal_command_says_the_board_is_in_the_bootloader() -> None:
    """⚠ "没插线"与"板子停在 bootloader"的下一步动作相反, 不许说成同一句话。

    判据是短码（界面按它选文案），而 `msg` 本身也要能独立读懂（它同时进 `conn.error`）。
    """
    s = Session(fake=True, dfu_engine=fake_engine.FakeEngine(present=True))
    try:
        with pytest.raises(Exception) as ei:
            s.execute("estop", {})
        assert type(ei.value).__name__ == "NotConnectedCommandError"
        assert ei.value.reason == "dfu_present", ei.value.reason
        assert "bootloader" in str(ei.value) and "烧录" in str(ei.value)
    finally:
        s.close()


def test_a_connect_failure_names_the_board_that_is_sitting_in_dfu() -> None:
    """连不上时那句话也要分开说: 否则操作员会去换线、重装驱动, 而板子只想被烧一次。"""
    engine = fake_engine.FakeEngine(present=True)
    s = Session(fake=True, dfu_engine=engine)
    try:
        err = litearm.TransportError("未发现 STM32 CDC 设备 (VID:PID 1d50:606f)")
        assert "bootloader" in s._connect_error_text(err)
        # 协议层/命令导致的失败与 DFU 无关 —— 不许把这句补上去, 那会把两种故障混成一句。
        assert "bootloader" not in s._connect_error_text(ValueError("别的错"))
    finally:
        s.close()

    engine = fake_engine.FakeEngine(present=False)
    s = Session(fake=True, dfu_engine=engine)
    try:
        err = litearm.TransportError("未发现 STM32 CDC 设备 (VID:PID 1d50:606f)")
        assert "bootloader" not in s._connect_error_text(err)
    finally:
        s.close()


def test_a_connect_failure_settles_the_status_before_it_probes_usb(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """⚠ 落 `error` 必须排在探 DFU **之前** —— 探 DFU 是一次真正的 USB 枚举 (几十毫秒起)。

    `connect()` 在 `connecting` 期间一律拒绝, 所以"这次失败还没收尾"与"下一次重试"之间
    的窗口就是那次枚举的长度: 界面在这个窗口里点「连接」会被判成"正在连接中", 点了什么都
    不发生 (`test_ports` 的"界面选的口是一次性的"正是被这个窗口顶掉的)。
    """
    seen = []
    engine = fake_engine.FakeEngine(present=True)

    def probe():
        # 判据就是**这一刻**的状态: `_connect_error_text` 走的正是这条枚举路径。
        seen.append(session.arm_info()["status"])
        return fake_engine.FakeHandle()

    monkeypatch.setattr(engine, "find_device", probe)
    session = Session(fake=True, dfu_engine=engine)

    def fail(target: str):
        raise litearm.TransportError(f"打不开 {target} (测试桩)")

    monkeypatch.setattr(session, "_dial", fail)
    try:
        assert session.connect("/dev/ttyACM9") is True
        assert _wait(lambda: session.arm_info()["status"] == "error")
        assert seen == ["error"], f"探 DFU 时会话还停在 {seen}: 落状态排在枚举后面了"
        # 只是把顺序换了, 细节一点不能少 —— 那句 DFU 仍要补进连接失败的原因里。
        assert "bootloader" in (session.arm_info()["error"] or "")
    finally:
        session.close()


def test_a_board_already_in_dfu_is_flashed_without_entering_it_again() -> None:
    """从 DFU 起跑: **没有会话**, 相位从 `wait_dfu` 起 —— 不 disarm、不 enter_dfu。

    ⚠ 跳过那两步的正当性只有一条: 应用没在跑 ⇒ 电机早已松力, 没有"要先失能"的东西。
    """
    engine = fake_engine.FakeEngine(steps=2)
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05, dfu_engine=engine)
    try:
        assert s.connected is False
        frames = []
        s.add_listener(frames.append)
        token = _inspect(s)["token"]

        started = s.execute("firmware_upgrade", {"token": token, "confirm": True})
        job = started["job"]
        assert _wait(lambda: any(f.get("t") == "firmware_result" for f in frames))

        phases = [f["phase"] for f in frames if f.get("t") == "firmware_progress"]
        assert phases[0] == dfu.PHASE_VALIDATE
        assert dfu.PHASE_DISARM not in phases, phases
        assert dfu.PHASE_ENTER_DFU not in phases, phases
        assert phases[1] == dfu.PHASE_WAIT_DFU
        assert phases[-3:] == [dfu.PHASE_DETACH, dfu.PHASE_RECONNECT, dfu.PHASE_DONE]

        result = [f for f in frames if f.get("t") == "firmware_result"][-1]
        assert result["ok"] is True, result
        assert result["job"] == job
        assert engine.last.written is not None
        assert engine.last.left is True
        # 烧完接回来了 —— 这条路的**目的**就是让板子重新有应用态。
        assert s.connected is True
        assert s._upgrading is False
    finally:
        s.close()


def test_a_failure_on_the_dfu_path_still_pulls_the_device_out() -> None:
    """板子本来就在 bootloader 里 —— 失败时更不能把它留在那儿 (见 `job` 的不变量)。"""
    engine = fake_engine.FakeEngine(steps=2, fail="flash")
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05, dfu_engine=engine)
    try:
        frames = []
        s.add_listener(frames.append)
        token = _inspect(s)["token"]
        s.execute("firmware_upgrade", {"token": token, "confirm": True})
        assert _wait(lambda: any(f.get("t") == "firmware_result" for f in frames))
        result = [f for f in frames if f.get("t") == "firmware_result"][-1]
        assert result["ok"] is False
        assert result["reason"] == "flash_failed"
        assert engine.last.left is True, "失败的板子不许留在 bootloader 里"
    finally:
        s.close()


def test_the_dfu_path_refuses_when_the_board_vanished_before_the_start() -> None:
    """探测到开跑之间板子被拔了/已经复位回应用 —— 说清, 而不是白等 10s 枚举超时。"""

    class _Vanishing:
        """第一次问"在不在"时报在, 之后报不在 —— 复现那道极窄的窗口。"""

        def __init__(self) -> None:
            self.answers = 0

        def available(self) -> bool:
            return True

        def backend_status(self) -> str:
            return "假件 (窗口测试)"

        def find_device(self):
            self.answers += 1
            return object() if self.answers == 1 else None

    engine = _Vanishing()
    s = Session(fake=True, dfu_engine=engine)
    try:
        token = _inspect(s)["token"]
        with pytest.raises(FirmwareUpgradeError) as ei:
            s.execute("firmware_upgrade", {"token": token, "confirm": True})
        assert ei.value.reason == "dfu_device_absent"
        assert s._upgrading is False
    finally:
        s.close()


def test_a_dropped_ack_on_enter_dfu_still_detaches_the_board() -> None:
    """`CMD_ENTER_DFU` 的 ACK 被丢 ⇒ `enter_dfu()` 抛错, 而设备**已经跳了**。

    SDK 把这条边界写在自己的文档里 (`Arm.enter_dfu`): 固件在应答 FIFO 满时会丢掉
    `ACK{0x15}` (`usb_cmd.c` 的"满: 丢最新"), 设备却照样进 bootloader —— 于是这一步抛
    `TransportError`, 而板子已经在里面了。标志若置在调用**之后**, `_fail` 就不会去
    detach, 板子留在 bootloader 里"像坏了", 正是本模块开篇禁止的那个结局。
    """
    calls: list[str] = []

    class Hooks:
        def disarm(self) -> None:
            calls.append("disarm")

        def enter_dfu(self) -> None:
            calls.append("enter_dfu")
            raise dfu.job.UpgradeError("dfu_not_entered", "ACK 丢了 (桩)")

        def wait_for_dfu(self, is_cancelled) -> None:
            calls.append("wait")

        def flash(self, blob, base, on_progress) -> None:
            calls.append("flash")

        def detach(self) -> None:
            calls.append("detach")

        def reconnect(self, is_cancelled):
            calls.append("reconnect")
            return "/dev/ttyACM0", "1.9.0"

    summary = SimpleNamespace(name="fw.hex", size=1024, sha256="ab" * 32,
                              version="1.9.0")
    result = dfu.run_upgrade(blob=b"\x00" * 1024, base=dfu.engine.FLASH_BASE,
                             summary=summary, hooks=Hooks(), emit=lambda _p: None)

    assert result.ok is False and result.reason == "dfu_not_entered"
    assert "flash" not in calls
    assert "detach" in calls, "板子被留在 bootloader 里了"


def test_detaching_without_an_open_session_still_leaves_the_board() -> None:
    """`enter_dfu` 与 `wait_for_dfu` 之间失败时, 我们**还没打开**那个 DFU 设备。

    那个窗口里唯一的救法就是在设备上发一条 `DFU_DETACH`, 所以没有会话时也要现找一个
    ("没有会话"不等于"没有板子")。
    """
    engine = fake_engine.FakeEngine(steps=1)
    s = Session(fake=True, dfu_engine=engine)
    try:
        s._dfu_detach()

        assert engine.devices_made == 1, "没有去设备上发那条 DFU_DETACH"
        assert engine.last is not None and engine.last.left is True
        assert engine.last.opened is False            # 用完就关掉, 不占着设备
    finally:
        s.close()


def test_detaching_with_nothing_attached_is_a_no_op() -> None:
    """设备不在时 detach 什么都不做 —— 失败收尾本来也只是尽力而为, 不许再抛。"""
    engine = fake_engine.FakeEngine(steps=1, present=False)
    s = Session(fake=True, dfu_engine=engine)
    try:
        s._dfu_detach()
        assert engine.devices_made == 0
    finally:
        s.close()
