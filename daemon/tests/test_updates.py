"""更新检查的单测 —— 清单校验、版本比较、状态机与失败分类。

网络是注入的 (`Updater(fetch=...)`), 所以这组用例不需要联网, 也不会碰发布源。
真实的 `_http_get` 只在这里验证"非 HTTPS 直接拒绝"这一条; 它的状态码归类由
`Fetch` 注入路径覆盖。
"""
from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from litearm_studio_daemon import updates
from litearm_studio_daemon.updates import (
    Manifest,
    UpdateError,
    Updater,
    Version,
    parse_manifest,
    parse_version,
)

FIXED_NOW = datetime(2026, 12, 9, 8, 0, 0, tzinfo=timezone.utc)
SHA = "a" * 64


def test_required_update_blocks_the_synchronized_motion_command() -> None:
    """`movej_sync` moves the arm just like `movej`; a required update must gate it."""
    assert "movej_sync" in updates.REQUIRED_UPDATE_BLOCKED_COMMANDS


def test_required_update_blocks_the_cartesian_path_command() -> None:
    """`move_path` moves the arm just like `movel`; a required update must gate it."""
    assert "move_path" in updates.REQUIRED_UPDATE_BLOCKED_COMMANDS


def test_required_update_blocks_trajectory_replay_but_not_stop() -> None:
    """`trajectory_replay` moves the arm; `trajectory_stop` stays reachable."""
    assert "trajectory_replay" in updates.REQUIRED_UPDATE_BLOCKED_COMMANDS
    assert "trajectory_stop" not in updates.APPLY_BLOCKED_COMMANDS


def _manifest(**overrides) -> dict:
    """一份合法的 Windows 便携清单; 覆盖字段来构造坏形状。"""
    doc = {
        "schema": 1,
        "platform": "windows-amd64",
        "kind": "exe",
        "channel": "stable",
        "version": "0.27.0",
        "tag": "v0.27.0",
        "notesUrl": "https://github.com/nexform-tech/litearm-studio/releases/tag/v0.27.0",
        "minimumVersion": None,
        "asset": {
            "name": "litearm-studio-0.27.0-windows-amd64.exe",
            "url": "https://github.com/nexform-tech/litearm-studio/releases/download/v0.27.0/litearm-studio-0.27.0-windows-amd64.exe",
            "sha256": SHA,
            "size": 21897752,
        },
    }
    doc.update(overrides)
    return doc


def _combined_manifest(**overrides) -> dict:
    """一份合法的合并清单 (schema 2): Windows 便携 + Linux deb 两个平台。"""
    windows = _manifest()
    deb = _manifest(
        platform="linux-amd64-deb", kind="deb",
        asset={
            "name": "litearm-studio_0.27.0_amd64.deb",
            "url": "https://github.com/nexform-tech/litearm-studio/releases/download/v0.27.0/litearm-studio_0.27.0_amd64.deb",
            "sha256": SHA,
            "size": 23837852,
        })
    doc = {
        "schema": 2,
        "channel": windows["channel"],
        "version": windows["version"],
        "tag": windows["tag"],
        "notesUrl": windows["notesUrl"],
        "minimumVersion": windows["minimumVersion"],
        "platforms": {
            "windows-amd64": {"kind": "exe", "asset": windows["asset"]},
            "linux-amd64-deb": {"kind": "deb", "asset": deb["asset"]},
        },
    }
    doc.update(overrides)
    return doc


def _raw(doc: dict) -> bytes:
    return json.dumps(doc).encode("utf-8")


def _parse(doc: dict, **kwargs) -> Manifest:
    return parse_manifest(_raw(doc), platform="windows-amd64", kind="exe", **kwargs)


def _updater(fetch, *, current: str = "0.26.1", platform: str = "windows-amd64",
             distribution: str = "portable", enabled: bool = True) -> Updater:
    return Updater(
        current_version=current,
        base_url="https://updates.example.test/litearm/",
        distribution=distribution,
        platform=platform,
        enabled=enabled,
        fetch=fetch,
        now=lambda: FIXED_NOW,
    )


# ------------------------------------------------------------------ 版本比较


def test_version_accepts_both_tag_spellings_and_orders_numerically():
    assert parse_version("v0.26.1") == parse_version("0.26.1") == Version(0, 26, 1)
    # 字符串比较会把 0.10.0 排在 0.9.9 前面 —— 这里必须是数值比较。
    assert parse_version("0.9.9") < parse_version("0.10.0")


@pytest.mark.parametrize("bad", ["", "v", "0.26", "0.26.1.2", "0.26.1-rc1",
                                 "0.0.0+dev", "0.26.1-3-gabc123", "nightly"])
def test_version_rejects_anything_that_is_not_a_release_tag(bad):
    """dev / describe / prerelease 版本不是发布产物, 不能参与自动更新。"""
    with pytest.raises(ValueError):
        parse_version(bad)


# ------------------------------------------------------------------ 清单校验


def test_a_valid_manifest_parses():
    manifest = _parse(_manifest())

    assert manifest.version == Version(0, 27, 0)
    assert manifest.tag == "v0.27.0"
    assert manifest.channel == "stable"
    assert manifest.asset_name == "litearm-studio-0.27.0-windows-amd64.exe"
    assert manifest.sha256 == SHA
    assert manifest.size == 21897752
    assert manifest.minimum_version is None


def test_a_combined_manifest_parses_the_entry_for_this_platform():
    doc = _combined_manifest()

    manifest = parse_manifest(_raw(doc), platform="linux-amd64-deb", kind="deb")
    assert manifest.version == Version(0, 27, 0)
    assert manifest.asset_name == "litearm-studio_0.27.0_amd64.deb"

    with pytest.raises(UpdateError) as excinfo:
        parse_manifest(_raw(doc), platform="linux-arm64", kind="exe")
    assert excinfo.value.reason == "bad-manifest"
    with pytest.raises(UpdateError) as excinfo:
        parse_manifest(_raw(doc), platform="windows-amd64", kind="deb")
    assert excinfo.value.reason == "bad-manifest"


@pytest.mark.parametrize("doc,reason", [
    ({"schema": 3}, "bad-manifest"),
    ({"platform": "linux-amd64"}, "bad-manifest"),
    ({"kind": "deb"}, "bad-manifest"),
    ({"version": "0.27"}, "bad-manifest"),
    ({"minimumVersion": "soon"}, "bad-manifest"),
    ({"notesUrl": "http://example.test/notes"}, "bad-manifest"),
])
def test_a_manifest_with_a_bad_top_level_field_is_refused(doc, reason):
    merged = _manifest()
    merged.update(doc)
    with pytest.raises(UpdateError) as excinfo:
        _parse(merged)
    assert excinfo.value.reason == reason


@pytest.mark.parametrize("asset,reason", [
    ({"sha256": "not-a-hash"}, "bad-manifest"),
    ({"size": 0}, "bad-manifest"),
    ({"size": 10 ** 12}, "bad-manifest"),
    ({"url": "http://example.test/x.exe"}, "bad-manifest"),
    ({"url": "https://example.test/other.exe"}, "bad-manifest"),
    ({"name": ""}, "bad-manifest"),
])
def test_a_manifest_with_a_bad_asset_is_refused(asset, reason):
    merged = _manifest()
    merged["asset"] = {**_manifest()["asset"], **asset}
    with pytest.raises(UpdateError) as excinfo:
        _parse(merged)
    assert excinfo.value.reason == reason


def test_plain_http_is_only_allowed_for_loopback_when_explicitly_enabled():
    """本地联调可以指 http://127.0.0.1, 生产清单与产物必须 HTTPS。"""
    doc = _manifest()
    doc["asset"] = {**doc["asset"], "url": "http://127.0.0.1:8000/" + doc["asset"]["name"]}
    with pytest.raises(UpdateError):
        _parse(doc)
    assert _parse(doc, allow_insecure=True).asset_url.startswith("http://127.0.0.1")


def test_non_json_is_refused():
    with pytest.raises(UpdateError) as excinfo:
        parse_manifest(b"not json", platform="windows-amd64", kind="exe")
    assert excinfo.value.reason == "bad-manifest"


# ------------------------------------------------------------------ 状态机


def test_a_newer_manifest_moves_to_available():
    updater = _updater(lambda url, timeout: _raw(_manifest()))

    state = updater.check()

    assert state["status"] == "available"
    assert state["latest"] == {
        "version": "0.27.0",
        "notesUrl": "https://github.com/nexform-tech/litearm-studio/releases/tag/v0.27.0",
        "size": 21897752,
        "kind": "exe",
        "required": False,
    }
    assert state["lastCheckedAt"] == "2026-12-09T08:00:00Z"
    assert state["error"] is None


@pytest.mark.parametrize("version", ["0.26.1", "0.26.0", "0.25.9"])
def test_same_or_older_manifest_is_up_to_date(version):
    updater = _updater(lambda url, timeout: _raw(_manifest(version=version)))

    state = updater.check()

    assert state["status"] == "up-to-date"
    assert state["latest"] is None


def test_minimum_version_marks_the_update_as_required():
    updater = _updater(lambda url, timeout: _raw(_manifest(minimumVersion="0.27.0")))

    state = updater.check()

    assert state["status"] == "available"
    assert state["required"] is True
    assert state["latest"]["required"] is True


def test_minimum_version_below_the_running_version_is_not_required():
    updater = _updater(
        lambda url, timeout: _raw(_manifest(version="0.28.0", minimumVersion="0.26.0")))

    assert updater.check()["required"] is False


def test_an_unsatisfiable_minimum_does_not_enforce_an_update():
    """`minimumVersion` 高于清单版本时不能据此锁死运动。

    客户端装完清单提供的版本仍然低于 minimum, 而清单已经是最新: 强制更新只会
    让 `enable`/`movej` 永久被拒且没有可装的更新。生成器现在会拒绝这种清单;
    客户端再守一道, 强制更新的前提是清单版本本身满足 minimum。
    """
    updater = _updater(lambda url, timeout: _raw(
        _manifest(version="0.27.0", minimumVersion="0.28.0")))
    state = updater.check()
    assert state["status"] == "available"
    assert state["required"] is False
    assert updater.required() is False

    # 已经是最新版本、minimum 又高于它: 状态是 up-to-date, 同样不能强制。
    same = _updater(lambda url, timeout: _raw(
        _manifest(version="0.26.1", minimumVersion="0.27.0")))
    state = same.check()
    assert state["status"] == "up-to-date"
    assert state["required"] is False


def test_a_failed_recheck_does_not_clear_the_required_gate():
    updater = _updater(lambda url, timeout: _raw(_manifest(minimumVersion="0.27.0")))
    assert updater.check()["required"] is True

    updater._fetch = lambda url, timeout: (_ for _ in ()).throw(
        UpdateError("offline", "no network"))
    state = updater.check()

    # 一次网络抖动/404 不能让"必须先更新"的命令闸门失效。
    assert state["status"] == "error"
    assert state["required"] is True
    assert updater.required() is True

    # 只有一次成功的检查给出新结论时才清除。
    updater._fetch = lambda url, timeout: _raw(
        _manifest(version="0.26.1", minimumVersion="0.26.0"))
    assert updater.check()["required"] is False


def test_check_async_reports_checking_before_the_worker_finishes():
    started = threading.Event()
    release = threading.Event()

    def slow_fetch(url, timeout):
        started.set()
        assert release.wait(5)
        return _raw(_manifest())

    updater = _updater(lambda url, timeout: _raw(_manifest()))
    assert updater.check()["status"] == "available"
    updater._fetch = slow_fetch

    assert updater.check_async() is True
    # POST /api/update/check 的应答必须立刻带 `checking`, 否则前端不会开始轮询,
    # 后台检查找到的新版本可能永远不显示。
    assert updater.state()["status"] == "checking"
    assert started.wait(2)

    release.set()
    for _ in range(500):
        if not updater._checking:
            break
        time.sleep(0.01)
    assert updater.state()["status"] == "available"


def test_the_combined_manifest_is_fetched_first():
    seen = []

    def fetch(url, timeout):
        seen.append(url)
        return _raw(_combined_manifest())

    state = _updater(fetch).check()

    assert state["status"] == "available"
    assert seen == ["https://updates.example.test/litearm/latest.json"]


def test_an_old_release_falls_back_to_the_per_platform_manifest():
    seen = []

    def fetch(url, timeout):
        seen.append(url)
        if url.endswith("/latest.json"):
            raise UpdateError("no-manifest", "这个平台没有更新清单")
        return _raw(_manifest(platform="linux-amd64-deb", kind="deb"))

    state = _updater(fetch, platform="linux-amd64-deb", distribution="deb").check()

    assert state["status"] == "available"
    assert seen == [
        "https://updates.example.test/litearm/latest.json",
        "https://updates.example.test/litearm/latest-linux-amd64-deb.json",
    ]


def test_only_a_missing_combined_manifest_falls_back():
    seen = []

    def fetch(url, timeout):
        seen.append(url)
        raise UpdateError("offline", "连不上更新源")

    state = _updater(fetch).check()

    assert state["status"] == "error"
    assert state["error"]["reason"] == "offline"
    assert seen == ["https://updates.example.test/litearm/latest.json"]


def test_an_offline_check_is_an_error_state_but_not_an_exception():
    def offline(url, timeout):
        raise UpdateError("offline", "连不上更新源")

    state = _updater(offline).check()

    assert state["status"] == "error"
    assert state["error"] == {"reason": "offline", "message": "连不上更新源"}
    assert state["lastCheckedAt"] == "2026-12-09T08:00:00Z"


def test_an_unexpected_failure_is_wrapped_as_internal():
    def explode(url, timeout):
        raise RuntimeError("boom")

    state = _updater(explode).check()

    assert state["status"] == "error"
    assert state["error"]["reason"] == "internal"


def test_a_disabled_updater_never_fetches():
    calls = []

    updater = _updater(lambda url, timeout: calls.append(url) or b"", enabled=False)

    assert updater.check()["status"] == "disabled"
    assert updater.check_async() is False
    assert calls == []


# ------------------------------------------------------------------ 构建与平台


def test_platform_keys_cover_the_three_release_shapes(monkeypatch):
    monkeypatch.setattr(updates.platform_module, "machine", lambda: "x86_64")
    monkeypatch.setattr(updates.sys, "platform", "win32")
    assert updates.platform_key("portable") == "windows-amd64"

    monkeypatch.setattr(updates.sys, "platform", "linux")
    assert updates.platform_key("portable") == "linux-amd64"
    assert updates.platform_key("deb") == "linux-amd64-deb"

    monkeypatch.setattr(updates.sys, "platform", "darwin")
    assert updates.platform_key("portable") is None


def test_platform_keys_include_the_arm64_linux_release_shapes(monkeypatch):
    """arm64 Linux builds publish their own manifests: `linux-arm64` and `-deb`.

    The updater derives the key from `platform.machine()`, which reports
    `aarch64` on a Jetson Orin. Without the mapping it would request
    `latest-linux-aarch64.json` (404) or be mistaken for amd64 and download an
    x86-64 binary.
    """
    monkeypatch.setattr(updates.platform_module, "machine", lambda: "aarch64")
    monkeypatch.setattr(updates.sys, "platform", "linux")

    assert updates.architecture() == "arm64"
    assert updates.platform_key("portable") == "linux-arm64"
    assert updates.platform_key("deb") == "linux-arm64-deb"


def test_build_updater_explains_each_disabled_reason(monkeypatch):
    monkeypatch.setattr(updates.sys, "frozen", False, raising=False)
    assert updates.build_updater(version="0.26.1", base_url="", disabled=False).state()["reason"] == "no-base-url"
    assert updates.build_updater(version="0.26.1", base_url="https://x.test/", disabled=True).state()["reason"] == "disabled"
    assert updates.build_updater(version="0.26.1", base_url="https://x.test/").state()["reason"] == "source"


def test_a_frozen_release_build_gets_an_enabled_updater(monkeypatch):
    monkeypatch.setattr(updates.sys, "frozen", True, raising=False)
    monkeypatch.setenv("LITEARM_STUDIO_DISTRIBUTION", "portable")
    # Linux 是测试机; 平台键与机器无关的部分 (配置注入) 在这里被显式钉住。
    monkeypatch.setattr(updates.platform_module, "machine", lambda: "x86_64")

    def fetch(url, timeout):
        return _raw(_manifest(platform="linux-amd64"))

    updater = updates.build_updater(version="0.26.1", base_url="https://x.test/")
    updater._fetch = fetch  # 只替换网络, 其余路径与生产一致

    assert updater.enabled is True
    assert updater.state()["status"] == "idle"
    assert updater.check()["status"] == "available"


def test_a_frozen_build_with_a_dev_version_is_not_updatable(monkeypatch):
    monkeypatch.setattr(updates.sys, "frozen", True, raising=False)
    monkeypatch.setenv("LITEARM_STUDIO_DISTRIBUTION", "portable")

    state = updates.build_updater(version="0.0.0+dev", base_url="https://x.test/").state()

    assert state["enabled"] is False
    assert state["reason"] == "unsupported-version"


def test_insecure_url_is_refused_before_any_socket_is_opened():
    with pytest.raises(UpdateError) as excinfo:
        updates._http_get("http://example.test/latest.json", 1.0, allow_insecure=False)
    assert excinfo.value.reason == "insecure-url"


def test_a_redirect_out_of_https_is_refused():
    """`urlopen` 默认不限制重定向协议；第一次 302 之后 "只允许 HTTPS" 不能失效。"""
    handler = updates._HttpsOnlyRedirects(allow_insecure=False)
    request = urllib.request.Request("https://example.test/latest.json")
    with pytest.raises(urllib.error.HTTPError):
        handler.redirect_request(
            request, None, 302, "Found", {}, "http://example.test/latest.json")


def test_the_real_http_path_reads_a_loopback_manifest():
    """走一次真实的 socket —— 注入 `fetch` 的用例盖不住 urllib 这一层。"""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - stdlib 的命名
            body = _raw(_manifest(platform="linux-amd64", kind="exe"))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        updater = Updater(
            current_version="0.26.1",
            base_url=f"http://127.0.0.1:{server.server_port}/",
            distribution="portable",
            platform="linux-amd64",
            enabled=True,
            allow_insecure=True,
            now=lambda: FIXED_NOW,
        )
        state = updater.check()
    finally:
        server.shutdown()
        server.server_close()
        thread.join()

    assert state["status"] == "available"
    assert state["latest"]["version"] == "0.27.0"
