"""VR 桥生命周期用例 —— issue #11 的两种归属与两种停法, issue #21 的跨会话归属.

这里钉的是**判据**: 什么算"已在运行"、什么算"我们拉起的"、`--keep-bridge` 时停不停、
上一次会话留下的桥怎么认出来、systemd 的端口到底归谁。真去碰 systemd 的部分全部由
注入的 runner 替掉 —— 单测不该重启这台机器上的服务。

归属标记也写到 `tmp_path` 下 (见 `_private_state_dir`): 测试绝不能读到、更不能覆盖
跑测试的这台机器上真实的那一份。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from litearm_studio_daemon import bridge as bridge_mod
from litearm_studio_daemon.bridge import (
    BridgeManager,
    KEEP_ENV,
    NO_SUCH_PORT,
    UNIT,
    keep_requested,
)


@pytest.fixture(autouse=True)
def _private_state_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """每个用例一个空的归属标记目录, 不碰操作员真实的状态目录。"""
    state = tmp_path / "state"
    monkeypatch.setenv(bridge_mod.STATE_DIR_ENV, str(state))
    return state


class _Completed:
    def __init__(self, returncode: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class _Runner:
    """按 systemctl 子命令回答, 并记下每一次调用。

    `show` 要区分两种用法: `-p LoadState --value` (只问装没装) 与
    `-p ActiveState -p MainPID ...` (问属性, 输出 `KEY=value`)。issue #21 之后
    后者是判归属/判就绪的依据。
    """

    def __init__(self, *, loaded: bool = True, active: bool = False,
                 start_rc: int = 0, stop_rc: int = 0,
                 main_pid: int = 4242, invocation_id: str = "inv-1") -> None:
        self.loaded = loaded
        self.active = active
        self.start_rc = start_rc
        self.stop_rc = stop_rc
        self.main_pid = main_pid
        self.invocation_id = invocation_id
        self.calls: list[list[str]] = []
        self.call_kwargs: list[dict] = []

    def __call__(self, argv, **kwargs):
        self.calls.append(list(argv))
        self.call_kwargs.append(dict(kwargs))
        verb = argv[2]
        if verb == "show":
            names = [argv[i + 1] for i, arg in enumerate(argv) if arg == "-p"]
            if "LoadState" in names:
                return _Completed(0 if self.loaded else 1,
                                  "loaded\n" if self.loaded else "not-found\n")
            values = {}
            for name in names:
                if name == "ActiveState":
                    values[name] = "active" if self.active else "inactive"
                elif name == "MainPID":
                    values[name] = str(self.main_pid if self.active else 0)
                elif name == "InvocationID":
                    values[name] = self.invocation_id if self.active else ""
                elif name == "LoadState":
                    values[name] = "loaded" if self.loaded else "not-found"
            return _Completed(0, "".join(f"{key}={value}\n"
                                         for key, value in values.items()))
        if verb == "is-active":
            return _Completed(0 if self.active else 3)
        if verb == "start":
            self.active = self.start_rc == 0
            return _Completed(self.start_rc, "", "" if self.start_rc == 0 else "boom")
        if verb == "stop":
            self.active = False
            return _Completed(self.stop_rc, "", "" if self.stop_rc == 0 else "boom")
        return _Completed(0)

    def verbs(self) -> list[str]:
        return [call[2] for call in self.calls]


def _manager(runner: _Runner, **kwargs) -> BridgeManager:
    # 单测不真去等 8765; 默认端口跟着 runner 的 active 走 (start 之后才打开),
    # 再现"启动前没人听、启动后单元在听"的顺序。
    kwargs.setdefault("port_open", lambda port: runner.active)
    kwargs.setdefault("sleep", lambda seconds: None)
    # 单元自己就是那个监听者 (端口归属判据的默认假定)。
    kwargs.setdefault("process_listens", lambda pid, port: True)
    kwargs.setdefault("process_identity", lambda pid: f"test:{pid}")
    return BridgeManager(runner=runner, **kwargs)


def _seed_owner(manager: BridgeManager, **record) -> Path:
    """写一份"上一次会话留下"的归属标记 (绕过 manager 的写入路径, 模拟跨进程)."""
    path = manager.owner_file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"version": bridge_mod._OWNER_VERSION,
                    "port": manager.port, **record}),
        encoding="utf-8",
    )
    return path


# ------------------------------------------------------------------ 单元不存在

def test_unavailable_when_neither_unit_nor_command() -> None:
    runner = _Runner(loaded=False)
    manager = _manager(runner)
    assert manager.available is False
    assert manager.start() is False
    assert manager.status is not None and manager.status.state == "not_installed"
    manager.stop()
    assert runner.verbs() == ["show"], "单元都没有, 不该去 start/stop"


# ------------------------------------------------------------------ systemd

def test_starts_the_unit_when_it_is_not_running() -> None:
    runner = _Runner(loaded=True, active=False)
    manager = _manager(runner)

    assert manager.start() is True
    assert manager.started_by_us is True
    assert manager.status is not None and manager.status.state == "ready"
    assert "start" in runner.verbs()

    manager.stop()
    assert runner.verbs()[-1] == "stop"
    assert manager.started_by_us is False
    assert not manager.owner_file.exists()


def test_does_not_own_or_stop_a_bridge_that_was_already_running() -> None:
    """启动前已在跑 (systemd 自启 / 现场手工) ⇒ 不接管, 退出时也不停。"""
    runner = _Runner(loaded=True, active=True)
    manager = _manager(runner)

    assert manager.start() is True
    assert manager.started_by_us is False
    assert manager.status is not None and manager.status.state == "reused"

    manager.stop()
    assert "stop" not in runner.verbs()


def test_keep_bridge_leaves_our_own_bridge_running() -> None:
    runner = _Runner(loaded=True, active=False)
    manager = _manager(runner, keep=True)

    assert manager.start() is True
    manager.stop()
    assert "stop" not in runner.verbs()
    assert manager.started_by_us is False
    # 标记必须留下: 下一次会话还要认得出这份被保留的桥 (issue #21)。
    assert manager.owner_file.exists(), "被 keep 的桥要在下次会话里仍算我们的"


def test_start_failure_is_reported_and_not_owned() -> None:
    runner = _Runner(loaded=True, active=False, start_rc=1)
    manager = _manager(runner)

    assert manager.start() is False
    assert manager.started_by_us is False
    assert manager.status is not None and manager.status.state == "start_failed"
    manager.stop()
    assert "stop" not in runner.verbs()


def test_stop_failure_is_tolerated() -> None:
    runner = _Runner(loaded=True, active=False)
    manager = _manager(runner)
    manager.start()

    runner.stop_rc = 1
    manager.stop()  # 不抛: 退出路径上最不该做的事就是再掀一次桌子
    assert runner.verbs()[-1] == "stop"
    # 停失败就把标记留着: 下一次会话还能认出这份桥并再试一次。
    assert manager.owner_file.exists()


# ------------------------------------------------------------------ 跨会话归属 (issue #21)

def test_adopts_a_unit_left_by_an_earlier_session() -> None:
    """上一次会话起过 unit 就记下了 InvocationID; 这次还在跑就该接管并在退出时停。"""
    runner = _Runner(loaded=True, active=True, invocation_id="inv-1", main_pid=4242)
    manager = _manager(runner)
    _seed_owner(manager, mode="systemd", invocation_id="inv-1", main_pid=4242)

    assert manager.start() is True
    assert manager.started_by_us is True
    assert manager.status is not None and manager.status.state == "adopted"

    manager.stop()
    assert "stop" in runner.verbs()
    assert not manager.owner_file.exists()


def test_does_not_adopt_a_unit_that_was_restarted_elsewhere() -> None:
    """InvocationID 对不上 ⇒ 现在跑的那一份不是我们拉起的, 不接管也不停。"""
    runner = _Runner(loaded=True, active=True, invocation_id="inv-new")
    manager = _manager(runner)
    _seed_owner(manager, mode="systemd", invocation_id="inv-old", main_pid=4242)

    assert manager.start() is True
    assert manager.started_by_us is False
    assert manager.status is not None and manager.status.state == "reused"
    assert not manager.owner_file.exists(), "对不上的标记要清掉, 免得以后误杀"

    manager.stop()
    assert "stop" not in runner.verbs()


def test_adopts_a_command_bridge_left_by_an_earlier_session(monkeypatch) -> None:
    """命令式桥没有 Popen 句柄: 按 PID + 进程指纹认出来, 退出时按进程组停掉。"""
    runner = _Runner(loaded=False)
    alive = {"value": True}
    signalled: list[tuple[int, int]] = []

    def _identity(pid: int):
        return "test:4242" if alive["value"] else None

    def _killpg(pgid: int, sig: int) -> None:
        signalled.append((pgid, sig))
        alive["value"] = False

    monkeypatch.setattr(bridge_mod.os, "killpg", _killpg)
    manager = BridgeManager(
        command="some-bridge",
        runner=runner,
        popen=lambda argv, **kwargs: (_ for _ in ()).throw(
            AssertionError("接管时不该再拉起第二份")),
        port_open=lambda port: True,
        sleep=lambda seconds: None,
        process_identity=_identity,
        process_listens=lambda pid, port: True,
    )
    _seed_owner(manager, mode="command", pid=4242, identity="test:4242",
                command="some-bridge")

    assert manager.start() is True
    assert manager.started_by_us is True
    assert manager.status is not None and manager.status.state == "adopted"

    manager.stop()
    assert signalled and signalled[0][0] == 4242
    assert not manager.owner_file.exists()


def test_does_not_adopt_a_bridge_owned_by_a_live_studio() -> None:
    """另一个 studio 还在用这条桥: 复用可以, 接管后停掉不行 (review #24)."""
    runner = _Runner(loaded=False)
    manager = _manager(runner, command="some-bridge",
                       port_open=lambda port: True)
    _seed_owner(manager, mode="command", pid=4242, identity="test:4242",
                command="some-bridge", owner_pid=9999,
                owner_identity="test:9999")
    before = manager.owner_file.read_text(encoding="utf-8")

    assert manager.start() is True
    assert manager.started_by_us is False
    assert manager.status is not None and manager.status.state == "reused"
    assert manager.owner_file.read_text(encoding="utf-8") == before, \
        "活着的 owner 的标记不能被覆盖"

    manager.stop()
    assert manager.owner_file.exists(), "不是我们的桥, 退出时不能清标记"


def test_owner_marker_records_the_writing_daemon() -> None:
    """标记要记下写它的 daemon, 下一次会话才知道 owner 是否还活着."""
    runner = _Runner(loaded=True, active=False)
    manager = _manager(runner)

    assert manager.start() is True
    record = json.loads(manager.owner_file.read_text(encoding="utf-8"))
    assert record["owner_pid"] == os.getpid()
    assert record["owner_identity"] == f"test:{os.getpid()}"
    manager.stop()


def test_each_port_keeps_its_own_marker(tmp_path) -> None:
    """改 --bridge-port 不能覆盖旧端口的标记, 否则旧桥既没停也记不住."""
    runner = _Runner(loaded=True, active=False)
    old_manager = BridgeManager(
        runner=_Runner(loaded=False), port=8766, state_dir=tmp_path,
        port_open=lambda port: False, sleep=lambda seconds: None,
        process_identity=lambda pid: f"test:{pid}")
    old = _seed_owner(old_manager, mode="command", pid=4242,
                      identity="test:4242")
    before = old.read_text(encoding="utf-8")

    manager = BridgeManager(
        runner=runner, port=8765, state_dir=tmp_path,
        port_open=lambda port: runner.active, sleep=lambda seconds: None,
        process_listens=lambda pid, port: True,
        process_identity=lambda pid: f"test:{pid}")

    assert manager.owner_file != old
    assert manager.start() is True
    assert old.read_text(encoding="utf-8") == before, \
        "新端口的启动不能碰旧端口的标记"
    assert manager.owner_file.exists()
    manager.stop()


@pytest.mark.skipif(not sys.platform.startswith("linux"),
                    reason="zombie detection reads /proc")
def test_zombie_pid_marker_is_treated_as_dead() -> None:
    """僵尸进程的 /proc 指纹读不到、但 kill(pid,0) 仍为真；不能把标记留成永久垃圾."""
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    try:
        deadline = time.monotonic() + 5.0
        while bridge_mod._linux_process_state(proc.pid) != "Z":
            if time.monotonic() >= deadline:
                pytest.skip("child did not become a zombie in time")
            time.sleep(0.01)

        manager = _manager(_Runner(loaded=False), command="some-bridge",
                           port_open=lambda port: True)
        _seed_owner(manager, mode="command", pid=proc.pid,
                    identity="test:dead")

        assert manager._adopt_left_over() is False
        assert not manager.owner_file.exists(), "僵尸进程的旧标记要清掉"
    finally:
        proc.wait()


def test_stop_does_not_stop_an_adopted_unit_restarted_elsewhere() -> None:
    """接管后单元被别处 restart: InvocationID 变了, 退出时不能再按旧标记停它."""
    runner = _Runner(loaded=True, active=True, invocation_id="inv-1", main_pid=4242)
    manager = _manager(runner)
    _seed_owner(manager, mode="systemd", invocation_id="inv-1", main_pid=4242)

    assert manager.start() is True
    assert manager.started_by_us is True

    runner.invocation_id = "inv-2"
    manager.stop()
    assert "stop" not in runner.verbs()
    assert not manager.owner_file.exists(), "已不是我们的单元, 标记要清掉"


def test_wait_ready_does_not_trust_a_foreign_port_when_mainpid_is_unknown() -> None:
    """activating / MainPID=0 时端口有人答, 也不能宣布就绪 (issue #21 的残留竞态)."""
    runner = _Runner(loaded=True, active=True, main_pid=0)
    manager = _manager(runner, port_open=lambda port: True)

    assert manager._wait_ready(timeout_s=0.1) == "timeout"


def test_does_not_adopt_a_pid_that_now_belongs_to_another_process(monkeypatch) -> None:
    """PID 会被复用: 指纹对不上就当成别人的桥, 绝不按旧 PID 去杀。"""
    runner = _Runner(loaded=False)
    signalled: list[tuple[int, int]] = []
    monkeypatch.setattr(bridge_mod.os, "killpg",
                        lambda pgid, sig: signalled.append((pgid, sig)))

    manager = BridgeManager(
        command="some-bridge",
        runner=runner,
        popen=lambda argv, **kwargs: (_ for _ in ()).throw(
            AssertionError("端口有人答, 不该再拉起一份")),
        port_open=lambda port: True,
        sleep=lambda seconds: None,
        process_identity=lambda pid: "test:new",
        process_listens=lambda pid, port: True,
    )
    _seed_owner(manager, mode="command", pid=4242, identity="test:old",
                command="some-bridge")

    assert manager.start() is True
    assert manager.started_by_us is False
    assert manager.status is not None and manager.status.state == "reused"
    assert not manager.owner_file.exists()

    manager.stop()
    assert signalled == [], "不是我们的进程, 一个信号都不能发"


# ------------------------------------------------------------------ 端口归属 (issue #21)

def test_foreign_process_on_the_port_does_not_start_the_unit() -> None:
    """单元没在跑而端口有人答: 端口是外人的, 不要 start 单元 (那只会 EADDRINUSE)."""
    runner = _Runner(loaded=True, active=False)
    manager = _manager(runner, port_open=lambda port: True,
                       process_listens=lambda pid, port: False)

    assert manager.start() is True
    assert "start" not in runner.verbs()
    assert manager.started_by_us is False
    assert manager.status is not None and manager.status.state == "port_occupied"

    manager.stop()
    assert "stop" not in runner.verbs()


def test_unit_active_but_a_foreign_process_owns_the_port() -> None:
    """单元在跑、端口却不是它的 MainPID 在听 ⇒ port_occupied, 不能说成就绪."""
    runner = _Runner(loaded=True, active=True, main_pid=4242)
    manager = _manager(runner, process_listens=lambda pid, port: False)

    assert manager.start() is True
    assert manager.started_by_us is False
    assert manager.status is not None and manager.status.state == "port_occupied"
    assert "start" not in runner.verbs()


def test_start_reports_port_occupied_when_the_unit_never_owns_the_port() -> None:
    """拉起后端口亮了但归外人: 快速失败并收掉这次拉起的单元, 不把崩溃循环说成就绪."""
    port_up = {"value": False}

    class _PortAfterStart(_Runner):
        def __call__(self, argv, **kwargs):
            if argv[2] == "start":
                port_up["value"] = True  # 端口亮了, 但不是这个单元在听
            return super().__call__(argv, **kwargs)

    runner = _PortAfterStart(loaded=True, active=False, main_pid=4242)
    manager = BridgeManager(
        runner=runner, port_open=lambda port: port_up["value"],
        sleep=lambda seconds: None, process_listens=lambda pid, port: False,
        process_identity=lambda pid: f"test:{pid}")

    assert manager.start() is True
    assert manager.status is not None and manager.status.state == "port_occupied"
    assert "stop" in runner.verbs(), "没就绪的单元要收掉, 别让它继续崩溃重启"
    assert manager.started_by_us is False
    assert not manager.owner_file.exists()


def test_readiness_requires_the_unit_main_pid_to_own_the_port() -> None:
    """systemd 路径的就绪判据是 MainPID 在听, 不只是"端口有人答" (issue #21)."""
    runner = _Runner(loaded=True, active=False, main_pid=4242)
    manager = _manager(runner)
    assert manager.start() is True
    assert manager.status is not None and manager.status.state == "ready"
    # `_wait_ready` 问过 MainPID; fake runner 的主动态让端口归属核对通过。
    assert any("MainPID" in call for call in runner.calls)


# ------------------------------------------------------------------ 显式命令

class _Proc:
    def __init__(self, pid: int = 4242) -> None:
        self.pid = pid
        self.alive = True

    def poll(self):
        return None if self.alive else 0

    def wait(self, timeout=None):
        self.alive = False
        return 0

    def terminate(self):
        self.alive = False

    def kill(self):
        self.alive = False


def test_command_mode_starts_a_process_and_stops_its_group(monkeypatch) -> None:
    started: list[list[str]] = []
    proc = _Proc()
    port_up = {"value": False}

    def _popen(argv, **kwargs):
        started.append(list(argv))
        port_up["value"] = True  # 进程起来后端口就绪
        return proc

    signalled: list[tuple[int, int]] = []
    monkeypatch.setattr(bridge_mod.os, "getpgid", lambda pid: pid)
    monkeypatch.setattr(bridge_mod.os, "killpg",
                        lambda pgid, sig: signalled.append((pgid, sig)))

    manager = BridgeManager(
        command="some-bridge --flag",
        runner=_Runner(loaded=False),
        popen=_popen,
        port_open=lambda port: port_up["value"],
        sleep=lambda seconds: None,
        process_identity=lambda pid: f"test:{pid}",
    )

    assert manager.available is True
    assert manager.start() is True
    assert manager.status is not None and manager.status.state == "ready"
    assert started == [["some-bridge", "--flag"]]
    assert proc.alive is True
    # 归属标记在等就绪之前就写下了: 等待期间崩溃, 下一次会话仍认得出它。
    record = json.loads(manager.owner_file.read_text(encoding="utf-8"))
    assert record["mode"] == "command"
    assert record["pid"] == proc.pid
    assert record["identity"] == f"test:{proc.pid}"

    manager.stop()
    assert signalled and signalled[0][0] == proc.pid
    assert proc.alive is False
    assert not manager.owner_file.exists()


def test_does_not_start_a_second_command_bridge_when_one_is_listening() -> None:
    """端口已经在答 (别人的桥): 复用, 不接管、不再拉一份。"""
    manager = BridgeManager(
        command="some-bridge", runner=_Runner(loaded=False),
        popen=lambda argv, **kwargs: (_ for _ in ()).throw(
            AssertionError("不该再拉起一份")),
        port_open=lambda port: True, sleep=lambda seconds: None,
        process_identity=lambda pid: f"test:{pid}")

    assert manager.start() is True
    assert manager.started_by_us is False
    assert manager.status is not None and manager.status.state == "reused"


def test_command_mode_failure_does_not_claim_ownership() -> None:
    def _popen(argv, **kwargs):
        raise OSError("no such file")

    manager = BridgeManager(command="nope", runner=_Runner(loaded=False),
                            popen=_popen, port_open=lambda port: False,
                            sleep=lambda seconds: None)
    assert manager.start() is False
    assert manager.started_by_us is False


# ------------------------------------------------------------------ 就绪与超时

def test_start_fails_and_cleans_up_when_the_port_never_comes_up(monkeypatch) -> None:
    """拉起成功 ≠ 桥可用: 端口一直不就绪 ⇒ 收掉本次拉起的那份, 返回 False。"""
    runner = _Runner(loaded=True, active=False)
    monkeypatch.setattr(bridge_mod, "READY_TIMEOUT_S", 0.0)
    manager = BridgeManager(runner=runner, port_open=lambda port: False,
                            sleep=lambda seconds: None)

    assert manager.start() is False
    assert manager.started_by_us is False
    assert manager.status is not None and manager.status.state == "ready_timeout"
    assert "stop" in runner.verbs(), "没就绪的桥要收掉, 别让它继续占端口/串口"
    assert not manager.owner_file.exists()


def test_start_and_stop_allow_the_unit_its_full_stop_budget() -> None:
    runner = _Runner(loaded=True, active=False)
    manager = _manager(runner)
    manager.start()
    manager.stop()

    timeouts = {
        call[2]: kwargs.get("timeout")
        for call, kwargs in zip(runner.calls, runner.call_kwargs)
    }
    assert timeouts["start"] >= bridge_mod._SYSTEMCTL_ACTION_TIMEOUT_S
    assert timeouts["stop"] >= bridge_mod._SYSTEMCTL_ACTION_TIMEOUT_S


def test_readiness_uses_the_configured_port() -> None:
    seen: list[int] = []
    port_up = {"value": False}

    def _popen(argv, **kwargs):
        port_up["value"] = True  # 进程起来后端口才就绪
        return _Proc()

    manager = BridgeManager(
        command="some-bridge", runner=_Runner(loaded=False), port=9123,
        popen=_popen,
        port_open=lambda port: seen.append(port) or (port == 9123 and port_up["value"]),
        sleep=lambda seconds: None,
        process_identity=lambda pid: f"test:{pid}")

    assert manager.port == 9123
    assert manager.start() is True
    assert 9123 in seen


def test_unit_lookup_retries_after_a_transient_failure() -> None:
    """一次 systemctl 临时失败不能被缓存成"桥没装"。"""
    calls = {"show": 0}

    class _Flaky(_Runner):
        def __call__(self, argv, **kwargs):
            if argv[2] == "show":
                calls["show"] += 1
                if calls["show"] == 1:
                    raise OSError("系统总线还没起来")
            return super().__call__(argv, **kwargs)

    manager = BridgeManager(runner=_Flaky(loaded=True),
                            port_open=lambda port: True,
                            sleep=lambda seconds: None)
    assert manager.available is False
    assert manager.available is True


# ------------------------------------------------------------------ 归属标记

def test_owner_file_lives_under_the_state_dir(tmp_path, monkeypatch) -> None:
    state = tmp_path / "explicit-state"
    monkeypatch.setenv(bridge_mod.STATE_DIR_ENV, str(state))
    manager = BridgeManager(runner=_Runner(loaded=False))
    assert manager.owner_file == state / f"bridge-owner-{manager.port}.json"


def test_corrupt_owner_file_is_ignored(tmp_path, monkeypatch) -> None:
    """状态文件坏掉不能让程序起不来: 当作没有标记, 继续正常启动。"""
    runner = _Runner(loaded=True, active=False)
    manager = _manager(runner)
    manager.owner_file.parent.mkdir(parents=True, exist_ok=True)
    manager.owner_file.write_text("not json", encoding="utf-8")

    assert manager.start() is True
    assert manager.status is not None and manager.status.state == "ready"


# ------------------------------------------------------------------ 环境变量

@pytest.mark.parametrize("value,expected", [
    ("1", True), ("true", True), ("YES", True), ("on", True),
    ("", False), ("0", False), ("no", False),
])
def test_keep_requested_reads_the_environment(monkeypatch, value, expected) -> None:
    monkeypatch.setenv(KEEP_ENV, value)
    assert keep_requested(value) is expected


def test_no_such_port_is_deliberately_nonexistent() -> None:
    """这个名字本身就是契约: 它不该指向任何真设备。"""
    assert NO_SUCH_PORT == "/dev/ttyDOES_NOT_EXIST"
    assert UNIT == "litearm-vr-bridge"
    assert os.path.exists(NO_SUCH_PORT) is False, "NO_SUCH_PORT 不能指向真设备"
