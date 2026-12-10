"""下载、校验、helper 与 `.deb` 安装的单测。

这一组用例刻意把"外部世界"都换成注入点:
* 网络走一个真的环回 HTTP 服务（`_download_asset` 的 socket 层要覆盖）；
* helper / pkexec / apt-get 走模块级函数的替换 —— CI 上既没有真实更新源,
  也不该真的去动 dpkg。
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from litearm_studio_daemon import updates
from litearm_studio_daemon.updates import (
    ApplyError,
    DownloadCancelled,
    HelperPlan,
    Manifest,
    UpdateError,
    Updater,
    _download_asset,
    _parse_helper_plan,
    _write_helper_plan,
    run_apply_helper,
)

FIXED_NOW = datetime(2026, 12, 9, 8, 0, 0, tzinfo=timezone.utc)


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _manifest_doc(asset: bytes, *, url: str, name: str,
                  version: str = "0.27.0", kind: str = "exe",
                  platform: str = "linux-amd64") -> dict:
    return {
        "schema": 1,
        "platform": platform,
        "kind": kind,
        "channel": "stable",
        "version": version,
        "tag": f"v{version}",
        "notesUrl": "https://example.test/notes",
        "minimumVersion": None,
        "asset": {"name": name, "url": url, "sha256": _sha(asset),
                  "size": len(asset)},
    }


class _AssetServer:
    """最小 HTTP 服务 —— 只服务一份字节, 但足够覆盖 urllib 的读路径。"""

    def __init__(self, body: bytes, *, status: int = 200) -> None:
        self.body = body
        self.status = status
        self.hits = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - stdlib 命名
                outer.hits += 1
                self.send_response(outer.status)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(outer.body)))
                self.end_headers()
                self.wfile.write(outer.body)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_port}"

    def __enter__(self) -> "_AssetServer":
        self.thread.start()
        return self

    def __exit__(self, *exc) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


def _updater(tmp_path: Path, doc: dict, *, distribution: str = "portable",
             platform: str = "linux-amd64", asset_fetcher=None,
             name: str = "litearm-studio-daemon") -> Updater:
    executable = tmp_path / name
    executable.write_bytes(b"old")
    raw = json.dumps(doc).encode("utf-8")
    return Updater(
        current_version="0.26.1",
        base_url="http://127.0.0.1:9/",
        distribution=distribution,
        platform=platform,
        enabled=True,
        allow_insecure=True,
        now=lambda: FIXED_NOW,
        executable=str(executable),
        fetch=lambda url, timeout: raw,
        asset_fetcher=asset_fetcher,
    )


def _wait_for(predicate, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("条件在超时前没有成立")


# ------------------------------------------------------------------ 下载


def test_download_verifies_and_lands_on_the_target_new_path(tmp_path):
    asset = b"new executable bytes" * 100
    with _AssetServer(asset) as server:
        doc = _manifest_doc(asset, url=f"{server.url}/asset.bin", name="asset.bin")
        updater = _updater(tmp_path, doc)

        assert updater.check()["status"] == "available"
        state = updater.download()

    assert state["status"] == "ready"
    assert state["download"]["percent"] == 100.0
    assert state["install"]["path"].endswith("litearm-studio-daemon.new")
    assert Path(state["install"]["path"]).read_bytes() == asset
    # `.part` 只能是下载过程中的名字。
    assert not (tmp_path / "litearm-studio-daemon.new.part").exists()
    assert server.hits == 1


def test_a_deb_download_stays_readable_under_a_strict_umask(tmp_path):
    """apt-get 的 `_apt` 沙箱用户要读得到包; 文件权限不能跟着 umask 走。"""
    asset = b"deb bytes"
    with _AssetServer(asset) as server:
        doc = _manifest_doc(asset, url=f"{server.url}/litearm.deb",
                            name="litearm.deb", kind="deb",
                            platform="linux-amd64-deb")
        updater = _updater(tmp_path, doc, distribution="deb",
                           platform="linux-amd64-deb")
        old = os.umask(0o077)
        try:
            updater.check()
            state = updater.download()
        finally:
            os.umask(old)

    assert state["status"] == "ready"
    path = Path(state["install"]["path"])
    assert path.read_bytes() == asset
    assert stat.S_IMODE(path.stat().st_mode) == 0o644


def test_a_checksum_mismatch_leaves_no_partial_file(tmp_path):
    asset = b"good bytes"
    with _AssetServer(b"evil bytes") as server:   # 同样长度, 只换内容
        doc = _manifest_doc(asset, url=f"{server.url}/asset.bin", name="asset.bin")
        updater = _updater(tmp_path, doc)
        updater.check()
        state = updater.download()

    assert state["status"] == "error"
    assert state["error"]["reason"] == "checksum-mismatch"
    assert state["latest"]["version"] == "0.27.0"   # 还能据此重试
    assert not (tmp_path / "litearm-studio-daemon.new").exists()
    assert not (tmp_path / "litearm-studio-daemon.new.part").exists()


def test_a_size_mismatch_is_refused(tmp_path):
    asset = b"expected bytes"
    with _AssetServer(b"expected bytes plus more") as server:
        doc = _manifest_doc(asset, url=f"{server.url}/asset.bin", name="asset.bin")
        updater = _updater(tmp_path, doc)
        updater.check()
        state = updater.download()

    assert state["status"] == "error"
    assert state["error"]["reason"] == "bad-size"


def test_cancel_restores_available_and_removes_the_partial(tmp_path):
    entered = threading.Event()

    def slow_fetcher(url, destination, progress, cancel):
        entered.set()
        while not cancel.is_set():
            time.sleep(0.01)
        raise DownloadCancelled()

    doc = _manifest_doc(b"never written", url="https://example.test/x.bin",
                        name="x.bin")
    updater = _updater(tmp_path, doc, asset_fetcher=slow_fetcher)
    updater.check()

    assert updater.download_async() is True
    assert entered.wait(2.0)
    assert updater.cancel_download() is True
    _wait_for(lambda: updater.state()["status"] == "available")

    assert updater.state()["download"] is None
    assert not (tmp_path / "litearm-studio-daemon.new").exists()


def test_a_read_only_target_directory_is_refused_before_downloading(tmp_path, monkeypatch):
    doc = _manifest_doc(b"x", url="https://example.test/x.bin", name="x.bin")
    updater = _updater(tmp_path, doc)
    updater.check()
    monkeypatch.setattr(updates, "_directory_writable", lambda directory: False)

    assert updater.download_async() is False
    state = updater.state()
    assert state["status"] == "error"
    assert state["error"]["reason"] == "not-writable"
    assert state["latest"]["version"] == "0.27.0"


def test_a_second_download_does_not_start_a_second_worker(tmp_path):
    asset = b"new version bytes" * 50
    doc = _manifest_doc(asset, url="https://example.test/asset.bin",
                        name="asset.bin")
    started = threading.Event()
    release = threading.Event()

    def fetcher(url, destination, progress, cancel):
        started.set()
        assert release.wait(5)
        destination.write_bytes(asset)
        progress(len(asset))

    updater = _updater(tmp_path, doc, asset_fetcher=fetcher)
    updater.check()
    assert updater.download_async() is True
    assert started.wait(2)
    first_thread = updater._download_thread

    # 第二次请求只回报"已经在下载", 不能在同一个 `.part` 上再起一个 worker
    # (两个线程会互相 unlink 对方的文件, 失败路径还会删掉已验证的 `.new`)。
    assert updater.download_async() is True
    assert updater._download_thread is first_thread

    release.set()
    _wait_for(lambda: updater.state()["status"] == "ready")
    assert updater.download_path().read_bytes() == asset


def test_a_manifest_asset_name_cannot_escape_the_download_directory(tmp_path):
    doc = _manifest_doc(b"x", url="https://example.test/../escape.bin",
                        name="..")
    with pytest.raises(UpdateError) as excinfo:
        updates.parse_manifest(json.dumps(doc).encode(), platform="linux-amd64",
                               kind="exe")
    assert excinfo.value.reason == "bad-manifest"


def test_download_cancellation_mid_stream_is_not_an_error(tmp_path):
    cancel = threading.Event()

    def progress(received):
        cancel.set()   # 第一块之后就取消

    part = tmp_path / "asset.bin"
    with _AssetServer(b"x" * 1024) as server:
        with pytest.raises(DownloadCancelled):
            _download_asset(f"{server.url}/asset.bin", part,
                            expected_size=1024, expected_sha256=_sha(b"x" * 1024),
                            allow_insecure=True, progress=progress, cancel=cancel)
    assert not part.exists()
    assert not (tmp_path / "asset.bin.part").exists()


# ------------------------------------------------------------------ helper


def _plan(tmp_path: Path, *, source: bytes, target_bytes: bytes | None,
          sha: str | None = None) -> tuple[HelperPlan, Path, Path, Path]:
    target = tmp_path / "litearm-studio-daemon"
    if target_bytes is not None:
        target.write_bytes(target_bytes)
        os.chmod(target, 0o755)
    source_path = tmp_path / "litearm-studio-daemon.new"
    source_path.write_bytes(source)
    plan = HelperPlan(
        mode="replace", parent_pid=0,
        launch=(str(target), "--fake"),
        source=source_path, target=target,
        sha256=sha or _sha(source), size=len(source),
        log=tmp_path / "apply.log",
    )
    config = tmp_path / "apply.json"
    _write_helper_plan(config, plan)
    return plan, config, source_path, target


def test_helper_replaces_the_target_after_the_parent_exits(tmp_path):
    launched = []

    def spawn(command):
        launched.append(list(command))

    _, config, _, target = _plan(
        tmp_path, source=b"new version", target_bytes=b"old version")

    assert run_apply_helper(config, spawn=spawn) == 0
    assert target.read_bytes() == b"new version"
    assert (tmp_path / "litearm-studio-daemon.old").read_bytes() == b"old version"
    assert launched == [[str(target), "--fake"]]
    assert (tmp_path / "apply.log").is_file()


def test_helper_refuses_a_tampered_source_and_keeps_the_target(tmp_path):
    launched = []

    def spawn(command):
        launched.append(list(command))

    _, config, source, target = _plan(
        tmp_path, source=b"new version", target_bytes=b"old version",
        sha="0" * 64)

    assert run_apply_helper(config, spawn=spawn) == 3
    assert target.read_bytes() == b"old version"
    assert source.exists()
    # 父进程已经退出; 失败后必须把旧版本重新拉起来, 不能让窗口凭空消失。
    assert launched == [[str(target), "--fake"]]


def test_helper_restores_the_old_version_when_the_new_launch_fails(tmp_path):
    attempts = []

    def spawn(command, env=None):
        attempts.append(list(command))
        if len(attempts) == 1:
            raise OSError("cannot start the new version")
        return _Process()

    _, config, _, target = _plan(
        tmp_path, source=b"new version", target_bytes=b"old version")

    assert run_apply_helper(config, spawn=spawn) == 4
    # 新版本已经换进去了, 但启动失败 —— 必须把 .old 换回来并重启旧版本。
    assert target.read_bytes() == b"old version"
    assert not (tmp_path / "litearm-studio-daemon.old").exists()
    assert len(attempts) == 2
    assert all(command[0] == str(target) for command in attempts)


class _Process:
    """`Popen` 的最小替身: helper 只读 `poll()`。"""

    def __init__(self, code: int | None = None) -> None:
        self.code = code

    def poll(self):
        return self.code


def test_helper_rolls_back_when_the_new_version_dies_before_health(tmp_path):
    health = tmp_path / "healthy.json"
    launched = []

    def spawn(command, env=None):
        launched.append((list(command), dict(env or {})))
        return _Process(1)      # 新进程启动阶段就退出了

    _, config, _, target = _plan(
        tmp_path, source=b"new version", target_bytes=b"old version")
    plan = updates._read_helper_plan(config)
    _write_helper_plan(config, HelperPlan(
        mode=plan.mode, parent_pid=0, launch=plan.launch,
        source=plan.source, target=plan.target,
        sha256=plan.sha256, size=plan.size,
        log=plan.log, health=health))

    assert run_apply_helper(config, spawn=spawn, health_timeout=0.5) == 5
    assert target.read_bytes() == b"old version"       # 已回滚
    assert not (tmp_path / "litearm-studio-daemon.old").exists()
    assert len(launched) == 2                          # 新版本 + 回滚后的旧版本
    assert launched[0][1][updates.UPDATE_HEALTH_ENV] == str(health)


def test_helper_keeps_the_new_version_once_health_is_reported(tmp_path):
    health = tmp_path / "healthy.json"
    launched = []

    def spawn(command, env=None):
        launched.append(list(command))
        health.write_text("{}\n", encoding="utf-8")
        return _Process()

    _, config, _, target = _plan(
        tmp_path, source=b"new version", target_bytes=b"old version")
    plan = updates._read_helper_plan(config)
    _write_helper_plan(config, HelperPlan(
        mode=plan.mode, parent_pid=0, launch=plan.launch,
        source=plan.source, target=plan.target,
        sha256=plan.sha256, size=plan.size,
        log=plan.log, health=health))

    assert run_apply_helper(config, spawn=spawn, health_timeout=1.0) == 0
    assert target.read_bytes() == b"new version"
    assert (tmp_path / "litearm-studio-daemon.old").read_bytes() == b"old version"
    assert len(launched) == 1
    assert not health.exists()                         # helper 消费掉标记


def test_helper_removes_its_own_temporary_directory(tmp_path):
    helper_dir = tmp_path / (updates.HELPER_TMP_PREFIX + "test")
    helper_dir.mkdir()
    target = tmp_path / "litearm-studio-daemon"
    target.write_bytes(b"old version")
    source = tmp_path / "new-version"
    source.write_bytes(b"new version")
    config = helper_dir / "apply.json"
    _write_helper_plan(config, HelperPlan(
        mode="replace", parent_pid=0, launch=(str(target), "--fake"),
        source=source, target=target, sha256=_sha(b"new version"),
        size=len(b"new version"), log=helper_dir / "apply.log"))

    assert run_apply_helper(config, spawn=lambda command: None) == 0
    assert target.read_bytes() == b"new version"
    # helper 副本 (onedir 时可达数百 MB) 与配置一起删掉。
    assert not helper_dir.exists()


def test_stale_update_temp_dirs_are_swept(tmp_path, monkeypatch):
    stale = tmp_path / (updates.HELPER_TMP_PREFIX + "stale")
    stale.mkdir()
    old = time.time() - updates.STALE_TMP_AGE_S - 60
    os.utime(stale, (old, old))
    fresh = tmp_path / (updates.UPDATE_TMP_PREFIX + "fresh")
    fresh.mkdir()
    unrelated = tmp_path / "keep-me"
    unrelated.mkdir()
    monkeypatch.setattr(updates.tempfile, "gettempdir", lambda: str(tmp_path))

    updates._sweep_stale_temp_dirs()

    assert not stale.exists()
    assert fresh.exists()
    assert unrelated.exists()


def test_mark_startup_healthy_writes_only_when_the_helper_asks(tmp_path, monkeypatch):
    monkeypatch.delenv(updates.UPDATE_HEALTH_ENV, raising=False)
    updates.mark_startup_healthy()
    assert list(tmp_path.iterdir()) == []

    health = tmp_path / "healthy.json"
    monkeypatch.setenv(updates.UPDATE_HEALTH_ENV, str(health))
    updates.mark_startup_healthy()
    payload = json.loads(health.read_text(encoding="utf-8"))
    assert payload["pid"] == os.getpid()


def test_restart_plan_launches_the_installed_launcher(tmp_path):
    launched = []
    config = tmp_path / "apply.json"
    _write_helper_plan(config, HelperPlan(
        mode="restart", parent_pid=0,
        launch=("/usr/bin/litearm-studio", "--fake"),
        log=tmp_path / "apply.log"))

    assert run_apply_helper(config, spawn=lambda command: launched.append(list(command))) == 0
    assert launched == [["/usr/bin/litearm-studio", "--fake"]]


def test_helper_plan_rejects_relative_paths():
    with pytest.raises(ApplyError):
        _parse_helper_plan({
            "schema": 1, "mode": "replace", "parentPid": 1,
            "launch": ["/bin/true"], "source": "relative", "target": "/tmp/x",
            "sha256": "a" * 64, "size": 1,
        })


def test_child_environment_drops_pyinstaller_tracking(monkeypatch):
    monkeypatch.setenv("_MEIPASS", "/tmp/old-bundle")
    monkeypatch.setenv("_PYI_ARCHIVE_FILE", "/tmp/old-bundle/base_library.zip")
    env = updates._child_env()
    assert "_MEIPASS" not in env
    assert "_PYI_ARCHIVE_FILE" not in env
    assert env["PYINSTALLER_RESET_ENVIRONMENT"] == "1"


def test_prepare_helper_copy_copies_the_executable(tmp_path):
    executable = tmp_path / "litearm-studio-daemon"
    executable.write_bytes(b"binary")
    os.chmod(executable, 0o755)

    copy, directory = updates._prepare_helper_copy(executable)
    try:
        assert copy.read_bytes() == b"binary"
        assert os.access(copy, os.X_OK)
    finally:
        import shutil
        shutil.rmtree(directory, ignore_errors=True)


def test_prepare_helper_copy_keeps_the_internal_tree_for_onedir(tmp_path, monkeypatch):
    app = tmp_path / "app"
    app.mkdir()
    executable = app / "litearm-studio-daemon"
    executable.write_bytes(b"binary")
    internal = app / "_internal"
    internal.mkdir()
    (internal / "base_library.zip").write_bytes(b"runtime")
    monkeypatch.setattr(sys, "_MEIPASS", str(internal), raising=False)

    copy, directory = updates._prepare_helper_copy(executable)
    try:
        assert copy.read_bytes() == b"binary"
        assert (directory / "_internal" / "base_library.zip").read_bytes() == b"runtime"
    finally:
        import shutil
        shutil.rmtree(directory, ignore_errors=True)


# ------------------------------------------------------------------ `.deb`


def _proc(code: int, stdout: str = "", stderr: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess([], code, stdout, stderr)


def test_deb_identity_checks_package_and_version(tmp_path, monkeypatch):
    deb = tmp_path / "litearm-studio_0.27.0_amd64.deb"
    deb.write_bytes(b"deb")
    monkeypatch.setattr(updates.shutil, "which", lambda name: "/usr/bin/dpkg-deb")
    monkeypatch.setattr(updates, "_run_command",
                        lambda command, **kwargs: _proc(
                            0, "Package: litearm-studio\nVersion: 0.27.0\n"))
    updates._assert_deb_identity(deb, expected_version="0.27.0")

    monkeypatch.setattr(updates, "_run_command",
                        lambda command, **kwargs: _proc(
                            0, "Package: something-else\nVersion: 0.27.0\n"))
    with pytest.raises(ApplyError) as excinfo:
        updates._assert_deb_identity(deb, expected_version="0.27.0")
    assert excinfo.value.reason == "bad-package"

    monkeypatch.setattr(updates, "_run_command",
                        lambda command, **kwargs: _proc(
                            0, "Package: litearm-studio\nVersion: 0.26.0\n"))
    with pytest.raises(ApplyError) as excinfo:
        updates._assert_deb_identity(deb, expected_version="0.27.0")
    assert excinfo.value.reason == "bad-package"


@pytest.mark.parametrize("code,reason", [
    (0, None),
    (43, "bad-download"),
    (126, "auth-cancelled"),
    (127, "needs-privilege"),
    (125, "pkexec-error"),
    (100, "install-failed"),
])
def test_pkexec_exit_codes_map_to_distinct_reasons(tmp_path, monkeypatch, code, reason):
    deb = tmp_path / "litearm-studio_0.27.0_amd64.deb"
    deb.write_bytes(b"deb")
    apt_get = tmp_path / "apt-get"
    apt_get.write_bytes(b"")
    monkeypatch.setattr(updates, "APT_GET", apt_get)
    monkeypatch.setattr(
        updates, "_trusted_executable",
        lambda name: {"pkexec": "/usr/bin/pkexec",
                      "sha256sum": "/usr/bin/sha256sum",
                      "sh": "/bin/sh"}.get(name))
    monkeypatch.setattr(updates, "_run_command",
                        lambda command, **kwargs: _proc(code, stderr="boom"))
    if reason is None:
        updates._install_deb_with_pkexec(deb, sha256="0" * 64)
        return
    with pytest.raises(ApplyError) as excinfo:
        updates._install_deb_with_pkexec(deb, sha256="0" * 64)
    assert excinfo.value.reason == reason


def test_root_side_install_reverifies_the_copy_before_apt_get(
        tmp_path, monkeypatch):
    """提权后必须对 root-owned 副本重算哈希; 不能直接 apt-get 用户可写的路径。"""
    deb = tmp_path / "litearm-studio_0.27.0_amd64.deb"
    deb.write_bytes(b"deb")
    apt_get = tmp_path / "apt-get"
    apt_get.write_bytes(b"")
    seen = []
    monkeypatch.setattr(updates, "APT_GET", apt_get)
    monkeypatch.setattr(
        updates, "_trusted_executable",
        lambda name: {"pkexec": "/usr/bin/pkexec",
                      "sha256sum": "/usr/bin/sha256sum",
                      "sh": "/bin/sh"}.get(name))
    monkeypatch.setattr(updates, "_run_command",
                        lambda command, **kwargs: seen.append(list(command)) or _proc(0))
    sha = hashlib.sha256(deb.read_bytes()).hexdigest()

    updates._install_deb_with_pkexec(deb, sha256=sha)

    assert seen, "没有调用 pkexec"
    command = seen[0]
    assert command[0] == "/usr/bin/pkexec"
    assert command[1] == "/bin/sh"
    assert command[2] == "-c"
    script = command[3]
    # 副本先落到 root-only 临时目录, 再对副本校验, 最后安装副本 —— 不是安装原路径。
    assert "mktemp -d" in script
    assert "cp -- \"$1\"" in script
    assert "sha256sum" in script
    assert f"{apt_get} install -y \"$work/package.deb\"" in script
    assert command[-2:] == [str(deb), sha]


def _run_root_install_script(tmp_path, deb: Path, sha: str):
    """在非 root 下真的执行一次脚本 —— 校验的是脚本逻辑, 不是字符串形状。"""
    apt_get = tmp_path / "apt-get"
    recorded = tmp_path / "apt-call"
    apt_get.write_text(
        f"#!/bin/sh\nprintf '%s\\n' \"$@\" > '{recorded}'\nexit 0\n",
        encoding="utf-8")
    apt_get.chmod(0o755)
    script = (updates._DEB_ROOT_INSTALL_SCRIPT
              .replace("@SHA256SUM@", shutil.which("sha256sum"))
              .replace("@APT_GET@", str(apt_get)))
    proc = subprocess.run(
        ["/bin/sh", "-c", script, "litearm-update-deb", str(deb), sha],
        capture_output=True, text=True)
    return proc, recorded


def test_root_side_install_script_installs_a_verified_copy(tmp_path):
    deb = tmp_path / "litearm-studio_0.27.0_amd64.deb"
    deb.write_bytes(b"deb bytes")
    sha = hashlib.sha256(deb.read_bytes()).hexdigest()

    proc, recorded = _run_root_install_script(tmp_path, deb, sha)

    assert proc.returncode == 0, proc.stderr
    args = recorded.read_text(encoding="utf-8").splitlines()
    assert args[:2] == ["install", "-y"]
    assert args[2].endswith("package.deb")
    # apt-get 读的是 root 侧临时目录里的副本, 不是用户可写的原路径。
    assert args[2] != str(deb)
    # 脚本用完就删掉副本目录。
    assert not Path(args[2]).exists()
    assert not Path(args[2]).parent.exists()


def test_root_side_install_script_refuses_a_swapped_file(tmp_path):
    deb = tmp_path / "litearm-studio_0.27.0_amd64.deb"
    deb.write_bytes(b"deb bytes")

    proc, recorded = _run_root_install_script(tmp_path, deb, "0" * 64)

    assert proc.returncode == 43
    assert "checksum mismatch" in proc.stderr
    assert not recorded.exists()        # apt-get 根本没有被调用
    assert deb.read_bytes() == b"deb bytes"


def test_privileged_tools_never_come_from_the_caller_path(tmp_path, monkeypatch):
    """PATH 里的同名程序 (例如 ~/.local/bin) 不能进入 root 侧脚本。"""
    fake = tmp_path / "sha256sum"
    fake.write_text("#!/bin/sh\necho hijacked\n", encoding="utf-8")
    fake.chmod(0o755)
    monkeypatch.setenv(
        "PATH", str(tmp_path) + os.pathsep + os.environ.get("PATH", ""))

    trusted = updates._trusted_executable("sha256sum")

    assert trusted != str(fake)
    if trusted is not None:
        assert Path(trusted).resolve().parent in {
            directory.resolve() for directory in updates._TRUSTED_BIN_DIRS
        }


def test_pkexec_missing_reports_the_exact_command(tmp_path, monkeypatch):
    deb = tmp_path / "litearm-studio_0.27.0_amd64.deb"
    deb.write_bytes(b"deb")
    monkeypatch.setattr(updates, "APT_GET", tmp_path / "missing-apt-get")
    monkeypatch.setattr(updates, "_trusted_executable", lambda name: None)
    with pytest.raises(ApplyError) as excinfo:
        updates._install_deb_with_pkexec(deb, sha256="0" * 64)
    assert excinfo.value.reason == "needs-privilege"
    assert "apt-get install -y" in (excinfo.value.command or "")


# ------------------------------------------------------------------ 状态机 / 安装


def _ready_updater(tmp_path, *, distribution="portable",
                   platform="linux-amd64", kind="exe",
                   name="litearm-studio-daemon.new") -> tuple[Updater, bytes, dict]:
    asset = b"new version bytes" * 50
    doc = _manifest_doc(asset, url=f"https://example.test/{name}", name=name,
                        kind=kind, platform=platform)
    if distribution == "deb":
        asset = b"deb bytes"
        doc = _manifest_doc(asset, url="https://example.test/litearm.deb",
                            name="litearm.deb", kind="deb",
                            platform="linux-amd64-deb")
    # 注入的下载器负责把字节写到目标; 校验仍由 Updater 的 ready 路径做。
    updater = _updater(
        tmp_path, doc, distribution=distribution, platform=platform,
        asset_fetcher=lambda url, destination, progress, cancel: (
            destination.write_bytes(asset), progress(len(asset)))[0])
    updater.check()
    assert updater.download()["status"] == "ready"
    return updater, asset, doc


def test_portable_apply_spawns_the_helper_with_a_replace_plan(tmp_path, monkeypatch):
    updater, asset, _ = _ready_updater(tmp_path)
    helper = tmp_path / "helper"
    helper.write_bytes(b"helper")
    spawned = []
    exit_called = threading.Event()
    monkeypatch.setattr(updates, "_prepare_helper_copy",
                        lambda executable: (helper, tmp_path))
    monkeypatch.setattr(updates, "_popen_detached",
                        lambda command: spawned.append(list(command)))

    result = updater.apply_async(on_exit=exit_called.set)
    assert result["ok"] is True
    assert exit_called.wait(2.0)

    assert updater.state()["status"] == "applying"
    assert spawned and spawned[0][0] == str(helper)
    assert spawned[0][1] == "--apply-update"
    plan = json.loads(Path(spawned[0][2]).read_text(encoding="utf-8"))
    assert plan["mode"] == "replace"
    assert plan["target"] == str(tmp_path / "litearm-studio-daemon")
    assert plan["source"] == str(tmp_path / "litearm-studio-daemon.new")
    assert plan["sha256"] == hashlib.sha256(asset).hexdigest()


def test_apply_before_download_is_refused(tmp_path):
    doc = _manifest_doc(b"x", url="https://example.test/x.bin", name="x.bin")
    updater = _updater(tmp_path, doc)
    updater.check()

    result = updater.apply_async()

    assert result == {"ok": False, "error": "not-ready"}
    assert updater.state()["applyError"]["reason"] == "not-ready"


def test_apply_reserves_the_gate_before_checking_safety(tmp_path):
    """安装占位必须先于 safety 读取 —— 这是闸门 check-then-act 的封口。"""
    updater, _, _ = _ready_updater(tmp_path)
    observed = []

    def precondition():
        observed.append(updater.applying())
        return ("arm-busy", "机械臂正在运动")

    result = updater.apply_async(precondition=precondition)

    assert result == {"ok": False, "error": "arm-busy"}
    assert observed == [True]
    assert updater.applying() is False          # 拒绝后释放, 命令恢复
    assert updater.state()["status"] == "ready"
    assert updater.state()["applyError"]["reason"] == "arm-busy"


def test_apply_releases_the_gate_when_the_safety_check_raises(tmp_path):
    updater, _, _ = _ready_updater(tmp_path)

    def precondition():
        raise RuntimeError("safety snapshot failed")

    with pytest.raises(RuntimeError):
        updater.apply_async(precondition=precondition)

    assert updater.applying() is False
    assert updater.state()["status"] == "ready"


def test_applying_stays_true_from_request_until_the_restart(tmp_path, monkeypatch):
    """安装一开始 `applying()` 就为真 —— 命令准入靠它在整段时间挡住运动。

    预检阶段 (`_applying`) 与安装已提交 (`status=applying`) 都要算; 预检失败时
    状态退回, `applying()` 也要跟着变回假。
    """
    updater, _, _ = _ready_updater(tmp_path)
    started = threading.Event()
    release = threading.Event()

    def slow_apply(manifest):
        started.set()
        release.wait(5.0)

    monkeypatch.setattr(updater, "_apply_portable", slow_apply)
    assert updater.apply_async()["ok"] is True
    assert started.wait(2.0)
    assert updater.applying() is True

    release.set()
    _wait_for(lambda: not updater._applying)
    # 安装已提交, 状态停在 applying 直到进程重启 —— 命令仍须被挡住。
    assert updater.applying() is True

    # 预检失败 (下载物被删) 会把状态退回 ready/available 并解除闸门。
    failed_dir = tmp_path / "failed"
    failed_dir.mkdir()
    failed, _, _ = _ready_updater(failed_dir)
    assert failed.download_path() is not None
    failed.download_path().unlink()
    assert failed.apply_async()["ok"] is True
    _wait_for(lambda: not failed._applying)
    assert failed.applying() is False


def test_a_failed_apply_precheck_returns_to_available_and_allows_a_retry(
        tmp_path, monkeypatch):
    updater, _, _ = _ready_updater(tmp_path)
    downloaded = updater.download_path()
    assert downloaded is not None
    downloaded.unlink()

    # 校验在安装线程里失败; 请求本身先被接受。
    assert updater.apply_async()["ok"] is True
    _wait_for(lambda: updater.state()["status"] == "available"
              and updater.state()["applyError"] is not None)
    _wait_for(lambda: not updater._applying)

    state = updater.state()
    assert state["applyError"]["reason"] == "not-ready"
    assert state["install"] is None
    assert state["download"] is None

    # 下载物不可用时退回 `available`: 页面可以重新下载, 而不是卡在 `ready`
    # 里反复点一个永远失败的安装按钮。
    assert updater.download_async() is True
    _wait_for(lambda: updater.state()["status"] == "ready")

    # `_applying` 已经复位, 再次安装能被接受 (这里替换掉真正的 helper 启动)。
    monkeypatch.setattr(updater, "_apply_portable", lambda manifest: None)
    assert updater.apply_async()["ok"] is True
    # 等安装线程真正收尾再结束用例: 否则 monkeypatch 会在它调用
    # `_apply_portable` 之前被还原, 线程会带着真 helper 落进下一个用例。
    _wait_for(lambda: not updater._applying)
    assert updater.state()["status"] == "applying"


def test_a_tampered_download_is_removed_and_reoffered(tmp_path):
    updater, _, _ = _ready_updater(tmp_path)
    path = updater.download_path()
    assert path is not None
    path.write_bytes(b"tampered")

    assert updater.apply_async()["ok"] is True
    _wait_for(lambda: updater.state()["status"] == "available"
              and updater.state()["applyError"] is not None)
    _wait_for(lambda: not updater._applying)

    # 坏文件被删掉, 状态回到 available; 页面可以重新下载。
    assert not path.exists()
    assert updater.state()["applyError"]["reason"] == "bad-download"
    assert updater.state()["install"] is None


def test_deb_apply_installs_then_spawns_a_restart_plan(tmp_path, monkeypatch):
    updater, asset, _ = _ready_updater(
        tmp_path, distribution="deb", platform="linux-amd64-deb", kind="deb")
    download_dir = updater._download_dir
    assert download_dir is not None and download_dir.is_dir()
    launcher = tmp_path / "litearm-studio"
    launcher.write_bytes(b"launcher")
    helper = tmp_path / "helper"
    helper.write_bytes(b"helper")
    spawned = []
    exit_called = threading.Event()
    installed = []

    monkeypatch.setattr(updates, "DEB_LAUNCHER", launcher)
    monkeypatch.setattr(updates, "_assert_deb_identity",
                        lambda deb, expected_version: None)
    monkeypatch.setattr(
        updates, "_install_deb_with_pkexec",
        lambda deb, **kwargs: installed.append(
            (Path(deb), Path(deb).read_bytes(), kwargs.get("sha256"))))
    monkeypatch.setattr(updates, "_prepare_helper_copy",
                        lambda executable: (helper, tmp_path))
    monkeypatch.setattr(updates, "_popen_detached",
                        lambda command: spawned.append(list(command)))

    assert updater.apply_async(on_exit=exit_called.set)["ok"] is True
    assert exit_called.wait(2.0)

    assert installed and installed[0][1] == asset
    assert installed[0][2] == hashlib.sha256(asset).hexdigest()
    assert updater.state()["install"] is None
    # 包已装好、重启 helper 已拉起 —— 下载目录与 .deb 不再留着占 /tmp。
    assert not download_dir.exists()
    plan = json.loads(Path(spawned[0][2]).read_text(encoding="utf-8"))
    assert plan["mode"] == "restart"
    assert plan["launch"][0] == str(launcher)


def test_a_cancelled_authorization_returns_to_ready(tmp_path, monkeypatch):
    updater, _, _ = _ready_updater(
        tmp_path, distribution="deb", platform="linux-amd64-deb", kind="deb")
    monkeypatch.setattr(updates, "_assert_deb_identity",
                        lambda deb, expected_version: None)
    monkeypatch.setattr(
        updates, "_install_deb_with_pkexec",
        lambda deb, **kwargs: (_ for _ in ()).throw(
            ApplyError("auth-cancelled", "操作员取消了解锁对话框")))

    result = updater.apply_async()

    assert result["ok"] is True          # 请求被接受, 失败在后台
    _wait_for(lambda: updater.state()["status"] == "ready")
    state = updater.state()
    assert state["applyError"]["reason"] == "auth-cancelled"
    assert state["install"] is not None   # 下载物还在, 可以重试
