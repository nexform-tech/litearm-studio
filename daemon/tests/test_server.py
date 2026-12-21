"""传输层单测 —— HTTP 健康检查、WS 契约、只监听本机的强制判据、命令行。"""
from __future__ import annotations

import asyncio
import contextlib
import json
import socket
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient

from litearm_studio_daemon.__main__ import build_parser, main
from litearm_studio_daemon.dfu import fake as fake_engine
from litearm_studio_daemon.errors import TrajectoryReplayError
from litearm_studio_daemon.server import (
    COMMAND_TIMEOUT_S,
    HTTP_PORT_TRIES,
    MOVE_PATH_COMMAND_TIMEOUT_S,
    Daemon,
    _Client,
    _is_energy_down_frame,
    _is_gripper_frame,
    _is_loopback,
    _is_parallel_frame,
    _is_supersede_frame,
    command_timeout_s,
    create_app,
    origin_allowed,
    pick_free_http_port,
    resolve_ui_dir,
)
from litearm_studio_daemon.session import Session

VERSION = "9.9.9-test"

def await_response(ws, *, limit: int = 20):
    """读帧直到 `res` —— 跳过 `log_meta` 这类流自身的帧。

    `log_meta` 是接入时宣告日志流位置的握手帧 (见 `Daemon._log_meta`), 它排在 `conn`
    之后、任何 `res` 之前。断言"下一条是 res"的用例必须跳过它; 反过来把宣告往后挪是
    错的 —— 页面必须先知道流的位置, 才分得清"中间断了"与"什么都没发生"。
    与 `conftest.py` 里的同名函数是一对: 那一个给用到 `next_frame` 的用例用。
    """
    for _ in range(limit):
        frame = ws.receive_json()
        if frame.get("t") == "res":
            return frame
    raise AssertionError(f"没有等到 res 帧 (已读 {limit} 条)")


def next_frame(ws, *, skip: tuple = ("log_meta",)):
    """读下一条不是流自身的帧。"""
    while True:
        frame = ws.receive_json()
        if frame.get("t") not in skip:
            return frame




def _client():
    """未连接的会话 + 应用 (静态目录强制指向不存在的路径 ⇒ 与构建产物有无无关)。"""
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    return session, app


# ------------------------------------------------------------------ 只监听本机

@pytest.mark.parametrize("host,expected", [
    ("127.0.0.1", True),
    ("localhost", True),
    ("::1", True),
    ("0.0.0.0", False),
    ("192.168.1.5", False),
    ("::", False),
])
def test_only_loopback_hosts_are_accepted(host: str, expected: bool) -> None:
    assert _is_loopback(host) is expected


def test_cli_refuses_a_non_loopback_host(capsys) -> None:
    """越线暴露一个能驱动机械臂的接口是安全事故 —— 命令行这一层就早退。"""
    assert main(["--host", "0.0.0.0"]) == 2
    assert "只允许监听本机" in capsys.readouterr().err


# --------------------------------------------------- 跨源 WebSocket 的准入判据

@pytest.mark.parametrize("origin,host,expected", [
    # 同源 + loopback: 生产形态 (页面由本进程伺服) 与 dev 代理都走这条
    ("http://127.0.0.1:8765", "127.0.0.1:8765", True),
    ("http://localhost:8765", "localhost:8765", True),
    ("http://[::1]:8765", "[::1]:8765", True),
    # 同源但端口不同 = 不同的源
    ("http://127.0.0.1:8765", "127.0.0.1:8766", False),
    # 别的站点直连本机端口
    ("http://evil.example", "127.0.0.1:8765", False),
    # DNS rebinding: Origin 与 Host 都是攻击者的域名 —— 同源判据会通过, 只有 Host
    # 白名单能拦下。这一条就是这套判据存在的核心理由。
    ("http://evil.example", "evil.example", False),
    # 非 http(s) 的源 (沙箱 iframe / 本地文件)
    ("null", "127.0.0.1:8765", False),
    ("file:///tmp/x.html", "127.0.0.1:8765", False),
    # 开发期前端 (vite) 显式放行
    ("http://localhost:5173", "127.0.0.1:8765", True),
])
def test_origin_allowed(origin: str, host: str, expected: bool) -> None:
    assert origin_allowed(origin, host) is expected


def test_origin_allowed_honours_extra_origins() -> None:
    """`--allow-origin` 是唯一的逃生口, 且只对它自己列出的那个源生效。"""
    assert origin_allowed("http://localhost:8000", "127.0.0.1:8765",
                          ["http://localhost:8000"]) is True
    assert origin_allowed("http://localhost:8001", "127.0.0.1:8765",
                          ["http://localhost:8000"]) is False


def test_ws_rejects_a_cross_origin_handshake() -> None:
    """任何网页都能连本机端口 —— 所以握手这一层就得拒。

    ⚠ `TestClient.websocket_connect` 把 URL 硬编码成 `ws://testserver`, `base_url`
    改不了 Host ⇒ 这里显式给 `host` 头, 才是"攻击者的页面连本机端口"的真实形状。
    """
    session, app = _client()
    try:
        with TestClient(app) as client:
            with pytest.raises(WebSocketDisconnect):
                with client.websocket_connect(
                        "/ws", headers={"origin": "http://evil.example",
                                        "host": "127.0.0.1:8765"}):
                    pytest.fail("跨源握手不该建立")
    finally:
        session.close()


def test_ws_rejects_a_dns_rebinding_handshake() -> None:
    """Origin 与 Host 都是攻击者的域名 —— 只有 Host 白名单能拦住它。"""
    session, app = _client()
    try:
        with TestClient(app) as client:
            with pytest.raises(WebSocketDisconnect):
                with client.websocket_connect(
                        "/ws", headers={"origin": "http://evil.example",
                                        "host": "evil.example"}):
                    pytest.fail("DNS rebinding 的握手不该建立")
    finally:
        session.close()


def test_ws_accepts_a_same_origin_handshake() -> None:
    """本进程自己伺服的页面 (生产形态) 必须照常连上。"""
    session, app = _client()
    try:
        with TestClient(app) as client:
            with client.websocket_connect(
                    "/ws", headers={"origin": "http://127.0.0.1:8765",
                                    "host": "127.0.0.1:8765"}) as ws:
                assert ws.receive_json()["t"] == "hello"
    finally:
        session.close()


def test_ws_accepts_a_client_without_an_origin_header() -> None:
    """没有 Origin = 非浏览器客户端 (脚本 / 原生工具)。浏览器一定会发, 故放行它不
    扩大威胁面 —— 本地进程本来就能直接开串口。"""
    session, app = _client()
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                assert ws.receive_json()["t"] == "hello"
    finally:
        session.close()


def test_ws_accepts_an_explicitly_allowed_origin() -> None:
    """`--allow-origin` 要真的穿到 `Daemon` 上, 而不只是被解析出来。"""
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"),
                     allow_origins=["http://localhost:8000"])
    try:
        with TestClient(app) as client:
            with client.websocket_connect(
                    "/ws", headers={"origin": "http://localhost:8000",
                                    "host": "127.0.0.1:8765"}) as ws:
                assert ws.receive_json()["t"] == "hello"
    finally:
        session.close()


# ------------------------------------------------------------------ 端口挑选

def test_pick_free_http_port_returns_a_bindable_port() -> None:
    port = pick_free_http_port("127.0.0.1", start=18765, tries=10)
    assert 18765 <= port < 18775
    with socket.socket() as s:
        # ⚠ 绑法与真实服务器保持一致 (探测函数本身就带 SO_REUSEADDR): 用裸 `bind`
        # 校验的话, TIME_WAIT 里的端口会让这条用例**假红** —— 实测过。
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(("127.0.0.1", port))


def test_pick_free_http_port_skips_an_occupied_port() -> None:
    with socket.socket() as taken:
        taken.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        taken.bind(("127.0.0.1", 0))
        taken.listen(1)
        busy = taken.getsockname()[1]
        assert pick_free_http_port("127.0.0.1", start=busy, tries=5) != busy


# ------------------------------------------------------------------ 静态目录

def test_resolve_ui_dir_is_none_when_missing(tmp_path: Path) -> None:
    assert resolve_ui_dir(None, repo_dist=tmp_path / "nope") is None
    assert resolve_ui_dir(str(tmp_path / "nope")) is None


def test_resolve_ui_dir_returns_an_existing_directory(tmp_path: Path) -> None:
    ui = tmp_path / "dist"
    ui.mkdir()
    assert resolve_ui_dir(str(ui)) == ui


def test_resolve_ui_dir_prefers_the_bundled_ui_when_frozen(tmp_path: Path,
                                                           monkeypatch) -> None:
    """PyInstaller 冻结后界面在 `_MEIPASS/dist` —— 仓库相对路径必然不存在。

    打包出来的可执行程序只有认这个路径, 才能免掉手工 `--ui-dir`。
    """
    bundled = tmp_path / "bundle" / "dist"
    bundled.mkdir(parents=True)
    monkeypatch.setattr(sys, "_MEIPASS", str(tmp_path / "bundle"), raising=False)
    # 仓库路径故意给一个不存在的目录: 冻结分支必须优先。
    assert resolve_ui_dir(None, repo_dist=tmp_path / "no-repo-dist") == bundled


def test_resolve_ui_dir_falls_back_when_the_bundle_has_no_ui(tmp_path: Path,
                                                            monkeypatch) -> None:
    monkeypatch.setattr(sys, "_MEIPASS", str(tmp_path / "empty-bundle"), raising=False)
    repo = tmp_path / "repo-dist"
    repo.mkdir()
    assert resolve_ui_dir(None, repo_dist=repo) == repo


def test_explicit_ui_dir_beats_the_bundle(tmp_path: Path, monkeypatch) -> None:
    bundled = tmp_path / "bundle" / "dist"
    bundled.mkdir(parents=True)
    explicit = tmp_path / "explicit"
    explicit.mkdir()
    monkeypatch.setattr(sys, "_MEIPASS", str(tmp_path / "bundle"), raising=False)
    assert resolve_ui_dir(str(explicit)) == explicit


# ------------------------------------------------------------------ SPA 兜底

def _spa_client(tmp_path: Path):
    """带静态目录的会话 —— 前端路由 (`/control` …) 在磁盘上没有对应文件。

    目录里同时放一份打包模型 (`description/`): 它是"URL 不随内容变"的那一类, 见下面的
    `test_fixed_url_files_are_revalidated` (issue #150)。
    """
    ui = tmp_path / "dist"
    (ui / "assets").mkdir(parents=True)
    (ui / "index.html").write_text("<!doctype html><title>liteart-ui</title>",
                                   encoding="utf-8")
    (ui / "assets" / "app.js").write_text("// app\n", encoding="utf-8")
    (ui / "description" / "urdf").mkdir(parents=True)
    (ui / "description" / "meshes").mkdir(parents=True)
    (ui / "description" / "urdf" / "litearm_description.urdf").write_text(
        '<robot name="litearm_description"><link name="base_link"/></robot>', encoding="utf-8")
    (ui / "description" / "meshes" / "base_link.stl").write_bytes(b"solid base\n")
    (ui / "favicon.svg").write_text("<svg/>", encoding="utf-8")
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, ui_dir=str(ui))
    return session, app


@pytest.mark.parametrize("route", ["/control", "/log", "/settings"])
def test_frontend_routes_fall_back_to_index_html(tmp_path: Path, route: str) -> None:
    """刷新 / 手输 URL 不能白屏 (issue #30)。

    ⚠ `StaticFiles(html=True)` 只补**目录**请求, 所以 `/` 本来是好的, 而这三条路由
    直接 404 —— 站内点击是客户端跳转, 只有硬加载才暴露, 所以一直没被发现。
    """
    session, app = _spa_client(tmp_path)
    try:
        with TestClient(app) as client:
            r = client.get(route)
            assert r.status_code == 200
            assert r.headers["content-type"].startswith("text/html")
            assert "liteart-ui" in r.text
    finally:
        session.close()


def test_root_and_real_assets_are_untouched(tmp_path: Path) -> None:
    """兜底不许吃掉静态资源本身。"""
    session, app = _spa_client(tmp_path)
    try:
        with TestClient(app) as client:
            assert "liteart-ui" in client.get("/").text
            js = client.get("/assets/app.js")
            assert js.status_code == 200
            assert "javascript" in js.headers["content-type"]
    finally:
        session.close()


@pytest.mark.parametrize("path", ["/api/typo", "/ws", "/assets/missing.js"])
def test_non_route_paths_keep_their_404(tmp_path: Path, path: str) -> None:
    """`/api/*`、`/ws`、带扩展名的资源路径都不兜底。

    接口打错字返回 200 的 HTML 会让调用方以为成功; 陈旧缓存去要一个已被清掉的
    `assets/index-<旧 hash>.js` 时, 404 才说得清是资源没了, 而不是 MIME 错。
    """
    session, app = _spa_client(tmp_path)
    try:
        with TestClient(app) as client:
            assert client.get(path).status_code == 404
            assert client.get("/api/health").status_code == 200   # 真接口不受影响
    finally:
        session.close()


# ------------------------------------------------- 静态资源的缓存指令 (issue #150)

@pytest.mark.parametrize("path", [
    "/description/urdf/litearm_description.urdf",   # 打包的模型本体
    "/description/meshes/base_link.stl",   # 模型引用的网格
    "/favicon.svg",                    # dist/ 根下同类的固定名字文件
    "/index.html",                     # 入口文档
    "/control",                        # SPA 兜底回来的还是那个入口文档
])
def test_fixed_url_files_are_revalidated(tmp_path: Path, path: str) -> None:
    """URL 不随内容变的文件, 必须每次加载都回来重新验证 (issue #150)。

    ⚠ 缺了这一句的实测后果: 窗口的 webview 磁盘缓存里留着升级前的
    `/description/urdf/litearm_description.urdf`, 重启后**一条静态请求都不发**, 3D 预览用旧模板的
    `package://` 名字去解析网格, 一个都挂不上 —— 画面上只剩地面与底座坐标轴。没有
    `Cache-Control` 时 WebKit 按启发式新鲜度复用旧字节, ETag 再准也没机会被问到。
    """
    session, app = _spa_client(tmp_path)
    try:
        with TestClient(app) as client:
            r = client.get(path)
            assert r.status_code == 200
            assert r.headers["cache-control"] == "no-cache"
    finally:
        session.close()


def test_content_addressed_assets_stay_cacheable(tmp_path: Path) -> None:
    """`assets/` 的文件名自带内容哈希 —— 别顺手把它的长缓存也废掉。

    45 个 chunk 每次加载都回来问一遍也"能跑", 但那是白花的; URL 已经编码了内容,
    同名必同字节, 缓存它不会骗人。判据因此是"在不在 `assets/` 下", 不是"要不要缓存"。
    """
    session, app = _spa_client(tmp_path)
    try:
        with TestClient(app) as client:
            r = client.get("/assets/app.js")
            assert r.status_code == 200
            assert "cache-control" not in r.headers
    finally:
        session.close()


def test_a_revalidation_learns_to_revalidate_again(tmp_path: Path) -> None:
    """304 上也要带 `cache-control` —— 那是旧缓存唯一的补救点 (issue #150)。

    ⚠ 这条用例专门盯着实现位置: 304 是 Starlette 在 `file_response` 内部由 200 的头
    裁出来的, 只在 `get_response` 外面加头的话 304 上就没有它。而 304 恰恰是"缓存里
    已经躺着旧字节"的客户端唯一一次回来的机会 —— 那一次不把 `no-cache` 交给它, 它就
    继续按启发式新鲜度拿旧的, 修了等于没修。
    """
    session, app = _spa_client(tmp_path)
    try:
        with TestClient(app) as client:
            first = client.get("/description/urdf/litearm_description.urdf")
            again = client.get("/description/urdf/litearm_description.urdf",
                               headers={"if-none-match": first.headers["etag"]})
            assert again.status_code == 304
            assert again.headers["cache-control"] == "no-cache"
    finally:
        session.close()


# ------------------------------------------------------------------ HTTP

def test_health_endpoint_reports_state_without_a_connection() -> None:
    session, app = _client()
    try:
        with TestClient(app) as client:
            r = client.get("/api/health")
            assert r.status_code == 200
            body = r.json()
            assert body["ok"] is True
            assert body["daemon"] == VERSION
            assert body["sdk"]                        # SDK 版本非空
            assert body["connected"] is False
            assert body["motionBusy"] is False
            assert body["ui"] is None                 # 没有静态目录时不报错
            assert body["conn"]["status"] == "disconnected"
    finally:
        session.close()


def test_ui_language_endpoint_serves_the_desktop_languages() -> None:
    """首屏语言由 daemon 交给页面, 而不是让 webview 的 navigator 猜。

    `index.html` 在 i18n 初始化之前同步加载这个文件, 所以正文必须是能执行的 JS
    (`window.__LITEARM_UI_LANGUAGES__ = [...]`), 且不能被任何一层缓存留住 —— 换个
    桌面 / 升级后重启的进程要让页面拿到新值。`/api/health` 报同一个值, 排障时问它即可。
    """
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"),
                     system_languages=["zh-CN", "zh", "en-US", "en"])
    try:
        with TestClient(app) as client:
            r = client.get("/api/ui-language.js")
            assert r.status_code == 200
            assert r.headers["content-type"].startswith("application/javascript")
            assert r.headers["cache-control"] == "no-store"
            assert ('window.__LITEARM_UI_LANGUAGES__ = '
                    '["zh-CN", "zh", "en-US", "en"];') in r.text
            assert client.get("/api/health").json()["uiLanguage"] == [
                "zh-CN", "zh", "en-US", "en"]
    finally:
        session.close()


def test_ui_language_endpoint_works_without_a_ui_directory() -> None:
    """没有前端目录时也答得出来 —— 排障会直接问它。"""
    session, app = _client()
    try:
        with TestClient(app) as client:
            r = client.get("/api/ui-language.js")
            assert r.status_code == 200
            assert "window.__LITEARM_UI_LANGUAGES__" in r.text
    finally:
        session.close()


def test_health_counts_connected_clients() -> None:
    session, app = _client()
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws"):
                assert client.get("/api/health").json()["clients"] == 1
            assert client.get("/api/health").json()["clients"] == 0
    finally:
        session.close()


def test_health_reports_whether_a_board_is_sitting_in_the_bootloader() -> None:
    """`dfu` 段回答的是"有没有一块板子停在 ROM bootloader 里"。

    ⚠ 它与 `connected` 是**两个独立的问题**: 板子在 DFU 里时 `connected` 必然为
      `False`, 而只报 `connected` 会让"没插线"与"板子等着被烧"长得一样 —— 这两件事的
      处置相反 (查线 vs 烧录/断电重上电)。见 `Session.dfu_status`。
    """
    session = Session(fake=True, reconnect=False, poll_period=0.05,
                      state_push_interval=0.05,
                      dfu_engine=fake_engine.FakeEngine(present=True))
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        with TestClient(app) as client:
            dfu = client.get("/api/health").json()["dfu"]
            assert dfu["present"] is True
            assert dfu["engineReady"] is True
            assert dfu["engine"]                       # 后端诊断串非空
            # 位置也要过 HTTP —— 不带界面时（脚本/排障）同样要能核对是哪一块板子。
            assert dfu["location"] == "1-3"
    finally:
        session.close()

    session = Session(fake=True, reconnect=False, poll_period=0.05,
                      state_push_interval=0.05,
                      dfu_engine=fake_engine.FakeEngine(present=False))
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        with TestClient(app) as client:
            assert client.get("/api/health").json()["dfu"]["present"] is False
    finally:
        session.close()


@pytest.mark.parametrize("fake", [True, False])
def test_health_reports_whether_the_session_is_fake(fake: bool) -> None:
    """`fake` 是复用判据的一半 (`instance.is_same_instance`)。

    ⚠ 缺了它, 真机版的启动会复用一个 `--fake` 的调试进程 —— 操作员对着假设备操作, 而那
    比多起一个进程更难发现。
    """
    session = Session(fake=fake, reconnect=False,
                      poll_period=0.05, state_push_interval=0.05)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        with TestClient(app) as client:
            assert client.get("/api/health").json()["fake"] is fake
    finally:
        session.close()


# ------------------------------------------------------------------ WS 契约

def test_ws_handshake_sends_hello_then_conn() -> None:
    session, app = _client()
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                hello = ws.receive_json()
                assert hello["t"] == "hello"
                assert hello["daemon"] == VERSION
                assert hello["sdk"]
                # 这个进程没有夹爪会话 ⇒ 能力位明确为假, 页面据此显示"本版本不支持",
                # 而不是一条永远不会到来的 gripper_conn 留下的连接故障。
                assert hello["gripper"] is False

                conn = next_frame(ws)
                assert conn["t"] == "conn"
                assert conn["status"] == "disconnected"
                assert "port" in conn and "firmware" in conn and "n" in conn
    finally:
        session.close()


def test_ws_reports_a_dead_link_on_the_conn_frame(monkeypatch) -> None:
    """#48 的交付面: 链路断在 WS 上必须**看得见** —— `error` 有原因、`port` 清空。

    这条钉的是操作员实际看到的那一帧 (计划 3.1 的 `conn`), 不是 `arm_info()` 的内部形状:
    前端顶栏只认这一帧。
    """
    from litearm.arm import Msg

    from litearm_studio_daemon.session import Session as _Session

    session = _Session(fake=True, reconnect=False, link_stale_after=0.1)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        assert session.connect() is True
        deadline = time.monotonic() + 5.0
        while not session.connected and time.monotonic() < deadline:
            time.sleep(0.01)
        assert session.connected, f"假会话没连上: {session.arm_info()}"

        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                assert ws.receive_json()["t"] == "hello"
                assert ws.receive_json()["status"] == "connected"
                assert ws.receive_json()["t"] == "log_meta"
                real = session._arm.get_state
                frozen = Msg(value=real().value, hz=0.0,
                             timestamp=time.monotonic() - 60.0)
                monkeypatch.setattr(session._arm, "get_state", lambda *a, **k: frozen)
                while True:
                    frame = ws.receive_json()
                    if frame["t"] == "conn" and frame["status"] != "connected":
                        break
                assert frame["status"] == "error", frame
                assert frame["port"] is None, f"端口必须清空: {frame}"
                assert frame["error"] and "链路已断开" in frame["error"], frame
    finally:
        session.close()


class _YieldingWS:
    """假 WebSocket: 写完第一帧就注入一条广播并让出事件循环。

    真实传输的 `send_text` 会让出控制权, 于是 50Hz 状态广播有机会插进握手帧之间 ——
    这条桩把那个竞态变成**确定性**的: 修复前 pump 一定能把 `state` 排在 `conn` 前。
    """

    def __init__(self, daemon) -> None:
        self.daemon = daemon
        self.sent: list[dict] = []
        #: 真实 WebSocket 有 `headers`; 准入判据要读它, 所以桩也得有 (空 = 无 Origin)。
        self.headers: dict = {}

    async def accept(self) -> None:
        pass

    async def send_text(self, data: str) -> None:
        self.sent.append(json.loads(data))
        if len(self.sent) == 1:
            self.daemon.broadcast({"t": "state", "stamp": 0.0, "state": {"q": []}})
            await asyncio.sleep(0)   # 让 pump 有机会跑
            await asyncio.sleep(0)

    async def receive_text(self) -> str:
        raise WebSocketDisconnect()


def test_ws_writes_hello_and_conn_before_any_state_frame() -> None:
    """握手顺序是契约 (计划 3.1): 注册客户端必须排在两条握手帧**之后**。

    ⚠ 上一版先把客户端塞进 `self.clients` 再写 `hello`/`conn`, 于是状态广播能经
    `_pump` 插进两者之间 —— 客户端会在还不知道 `n`/`firmware` 时先收到一帧 `state`。
    """
    session, app = _client()
    try:
        ws = _YieldingWS(app.state.daemon)
        asyncio.run(app.state.daemon.handle_ws(ws))
        kinds = [m["t"] for m in ws.sent]
        assert kinds[:2] == ["hello", "conn"], f"握手顺序被打断: {kinds}"
    finally:
        session.close()


# ------------------------------------------------- 一条坏帧不许带走整条通道 (issue #134)

class _RecordingWS:
    """只把发出去的帧收集起来的假 WebSocket (`_pump` / `_send_direct` 用)。"""

    def __init__(self) -> None:
        self.sent: list[dict] = []
        self.headers: dict = {}

    async def accept(self) -> None:
        pass

    async def send_text(self, data: str) -> None:
        self.sent.append(json.loads(data))

    async def receive_text(self) -> str:
        raise WebSocketDisconnect()


def test_one_unserialisable_frame_does_not_kill_the_push_pump() -> None:
    """NaN/inf 过 `json.dumps(allow_nan=False)` 会抛; 抛在 `_pump` 里 = 这个客户端的推送
    任务死掉, 而 socket 还开着、界面还显示已连接 (issue #134)。"""
    session, app = _client()
    try:
        daemon = app.state.daemon
        client = _Client(q=asyncio.Queue(maxsize=8))
        ws = _RecordingWS()
        client.q.put_nowait({"t": "state", "stamp": 0.0, "state": {"q": [float("nan")]}})
        client.q.put_nowait({"t": "state", "stamp": 0.1, "state": {"q": [0.0]}})

        async def run() -> bool:
            task = asyncio.create_task(daemon._pump(ws, client))
            for _ in range(200):
                if ws.sent:
                    break
                await asyncio.sleep(0.005)
            alive = not task.done()
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            return alive

        assert asyncio.run(run()) is True, "一条坏帧把推送任务带走了"
        # 坏帧丢它自己, 下一拍照发 —— 这正是"一条坏值只花一条帧"的意思。
        assert ws.sent == [{"t": "state", "stamp": 0.1, "state": {"q": [0.0]}}]
    finally:
        session.close()


def test_a_reply_that_cannot_be_serialised_still_lands_as_a_failure() -> None:
    """应答编不出来也得落地: 那一头等的是这条帧, 静默丢掉只会让它转到超时。"""
    session, app = _client()
    try:
        daemon = app.state.daemon
        client = _Client(q=asyncio.Queue(maxsize=8))
        ws = _RecordingWS()

        asyncio.run(daemon._send_direct(
            ws, client, {"t": "res", "id": 3, "ok": True, "v": {"bad": float("inf")}}))

        assert ws.sent == [{
            "t": "res", "id": 3, "ok": False,
            "err": {"kind": "BadMessage", "msg": "应答里有无法序列化的值"},
        }]
    finally:
        session.close()


def test_ws_rejects_a_non_json_frame() -> None:
    session, app = _client()
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()                 # hello
                ws.receive_json()                 # conn
                ws.receive_json()                 # log_meta
                ws.send_text("这不是 JSON")
                res = await_response(ws)
                assert res["t"] == "res"
                assert res["ok"] is False
                assert res["err"]["kind"] == "BadMessage"
    finally:
        session.close()


def test_ws_rejects_an_unknown_message_type() -> None:
    session, app = _client()
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()
                ws.receive_json()
                ws.send_json({"t": "nope", "id": 3})
                res = await_response(ws)
                assert res["id"] == 3
                assert res["err"]["kind"] == "BadMessage"
    finally:
        session.close()


def test_ws_connect_on_a_different_port_answers_ok_false() -> None:
    """已连着时 `connect` 指另一个口 ⇒ `res`(`ok:false`) 带原因, 不是静默 no-op。

    ⚠ issue #70 review 的 blocker 1: 上一版这一帧回 `ok:true` 且链路不动, 操作员的
    选择被无声吞掉。这里钉的是**线上形状** —— 前端靠这条 `res` 的 `err.kind`/`msg`
    把拒绝显示出来 (帧上有 id 才认领得到)。
    """
    from litearm_studio_daemon.session import Session as _Session

    session = _Session(fake=True, reconnect=False,
                       poll_period=0.05, state_push_interval=0.05)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        assert session.connect() is True
        deadline = time.monotonic() + 5.0
        while not session.connected and time.monotonic() < deadline:
            time.sleep(0.01)
        assert session.connected, f"假会话没连上: {session.arm_info()}"

        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()                 # hello
                ws.receive_json()                 # conn
                ws.send_json({"t": "connect", "id": 21, "port": "/dev/ttyACM0"})
                while True:                       # 状态帧会插进来, 认 id
                    frame = ws.receive_json()
                    if frame["t"] == "res" and frame["id"] == 21:
                        break
                assert frame["ok"] is False, frame
                assert frame["err"]["kind"] == "PortChangeWhileConnectedError", frame
                assert "换口请先断开" in frame["err"]["msg"], frame

        # 拒绝改口不该动链路: 还连在原来的口上。
        assert session.connected is True, "拒绝改口却把链路弄断了"
        assert session.arm_info()["port"] == "fake", session.arm_info()
    finally:
        session.close()


def test_ws_conn_frame_carries_both_cartesian_causes() -> None:
    """`conn` 帧必须同时带 `cart` 与 `cartProbeSilent` —— 前端只认这一帧。

    ⚠ `cart` 为假有两种成因 (固件确报不支持 / 探测那几帧丢了), 而**操作员的下一步不同**:
    一个刷固件, 一个查链路。少发一个字段, 界面上就只能挑一种说法 —— 而那一种恰好是错的
    那一半时间。
    """
    from litearm_studio_daemon.session import Session as _Session

    session = _Session(fake=True)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        assert session.connect() is True
        deadline = time.monotonic() + 5.0
        while not session.connected and time.monotonic() < deadline:
            time.sleep(0.01)
        assert session.connected, f"假会话没连上: {session.arm_info()}"

        arm = session._arm
        arm._cart_supported = False
        arm._cart_probe_silent = True

        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                assert ws.receive_json()["t"] == "hello"
                conn = ws.receive_json()
                assert conn["t"] == "conn", conn
                assert conn["cart"] is False, conn
                assert conn["cartProbeSilent"] is True, conn
    finally:
        session.close()


def test_ws_command_without_a_session_returns_a_structured_error() -> None:
    session, app = _client()
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()
                ws.receive_json()
                ws.send_json({"t": "cmd", "id": 7, "m": "enable", "p": {}})
                res = await_response(ws)
                assert res["t"] == "res"
                assert res["id"] == 7
                assert res["ok"] is False
                assert res["err"]["kind"] == "NotConnectedCommandError"
                assert res["err"]["method"] == "enable"
    finally:
        session.close()


def test_ws_license_command_round_trips_the_record() -> None:
    """`license` 的**线上形状**是契约 (docs/ACTIVATION.md): 前端解析的就是这一帧。

    ⚠ 特意走 WS 而不是直接调 `Session.execute`: 这里要钉的是 `res.v` 里到底有什么
    (键名、类型、三态字段) —— 那是前端唯一看得见的东西。
    """
    from litearm_studio_daemon.session import Session as _Session

    session = _Session(fake=True, reconnect=False,
                       poll_period=0.05, state_push_interval=0.05)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        assert session.connect() is True
        deadline = time.monotonic() + 5.0
        while not session.connected and time.monotonic() < deadline:
            time.sleep(0.01)
        assert session.connected, f"假会话没连上: {session.arm_info()}"

        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()                 # hello
                ws.receive_json()                 # conn
                ws.receive_json()                 # log_meta
                ws.send_json({"t": "cmd", "id": 11, "m": "license", "p": {}})
                while True:                       # 状态帧会插进来, 认 id
                    frame = ws.receive_json()
                    if frame["t"] == "res" and frame["id"] == 11:
                        break
                assert frame["ok"] is True, frame
                v = frame["v"]
                assert v["supported"] is True
                assert v["activated"] is True and v["state"] == 1
                assert v["stateName"] == "activated"
                # 签发器要的形态: 24 位小写 hex。
                assert len(v["uid"]) == 24 and v["uid"] == v["uid"].lower()
    finally:
        session.close()


def test_ws_command_requires_the_m_field() -> None:
    session, app = _client()
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()
                ws.receive_json()
                ws.send_json({"t": "cmd", "id": 8})
                res = await_response(ws)
                assert res["id"] == 8
                assert res["err"]["kind"] == "BadMessage"
    finally:
        session.close()


def test_command_timeout_is_method_aware() -> None:
    """`move_path` 的等待上限必须大于通用 60s (32 路点 + ACK 重试 + 停稳)。"""
    assert command_timeout_s("move_path") == MOVE_PATH_COMMAND_TIMEOUT_S
    assert command_timeout_s("movej") == COMMAND_TIMEOUT_S
    assert command_timeout_s("enable") == COMMAND_TIMEOUT_S
    assert MOVE_PATH_COMMAND_TIMEOUT_S > COMMAND_TIMEOUT_S


def test_command_timeout_covers_a_slow_movej_sync() -> None:
    """低速就绪姿态/回零的 SDK 预算远超 60s 时, 传输层必须更晚超时。"""
    params = {"q": [-3.0] + [0.0] * 6, "speed": 0.01}
    timeout = command_timeout_s("movej_sync", params, {"q": [0.0] * 7})
    sdk_budget = 3.0 / (0.01 * 1.75) + 5.0
    assert timeout > sdk_budget
    assert timeout > COMMAND_TIMEOUT_S
    # 没有参数时保持默认兜底。
    assert command_timeout_s("movej_sync") == COMMAND_TIMEOUT_S


def _trajectory_params(duration_s: float, speed=None) -> dict:
    params: dict = {"samples": [
        {"t": 10.0, "q": [0.0] * 7, "dq": [0.0] * 7},
        {"t": 10.0 + duration_s, "q": [0.0] * 7, "dq": [0.0] * 7},
    ]}
    if speed is not None:
        params["speed"] = speed
    return params


def test_command_timeout_covers_long_trajectory_replay() -> None:
    """流式回放按记录时长 / 倍率 + 60s 余量, 长轨迹不能再按 60s 先超时。"""
    assert command_timeout_s("trajectory_stop") == COMMAND_TIMEOUT_S
    # 120s 记录在 0.5x 下要 240s, 加 60s 余量 = 300s
    assert command_timeout_s(
        "trajectory_replay", _trajectory_params(120.0, 0.5)
    ) == pytest.approx(300.0)
    # 120s 记录在 0.75x 下要 160s, 加 60s 余量 = 220s
    assert command_timeout_s(
        "trajectory_replay", _trajectory_params(120.0, 0.75)
    ) == pytest.approx(220.0)
    # 加速 (>1x) 已不再允许: 视为非法倍率, 回退默认超时
    assert command_timeout_s(
        "trajectory_replay", _trajectory_params(120.0, 2.0)
    ) == COMMAND_TIMEOUT_S
    assert command_timeout_s(
        "trajectory_replay", _trajectory_params(120.0)
    ) == pytest.approx(180.0)
    assert command_timeout_s(
        "trajectory_replay", _trajectory_params(120.0, None)
    ) == pytest.approx(180.0)
    # 短轨迹的时长 + 60s 余量仍高于 60s 下限
    assert command_timeout_s(
        "trajectory_replay", _trajectory_params(5.0)) == pytest.approx(65.0)
    assert command_timeout_s(
        "trajectory_replay", _trajectory_params(0.0)) == COMMAND_TIMEOUT_S
    # 参数畸形/倍率非法时防御性回退默认值, 不抛异常
    assert command_timeout_s("trajectory_replay") == COMMAND_TIMEOUT_S
    assert command_timeout_s(
        "trajectory_replay", {"samples": "x"}) == COMMAND_TIMEOUT_S
    assert command_timeout_s(
        "trajectory_replay",
        {"samples": [{"t": 0}, {"t": "x"}]}) == COMMAND_TIMEOUT_S
    assert command_timeout_s(
        "trajectory_replay",
        {"samples": [{"t": 1}, {"t": 0}]}) == COMMAND_TIMEOUT_S
    assert command_timeout_s(
        "trajectory_replay",
        {"samples": [{"t": 0}, {"t": 10}], "speed": 0}) == COMMAND_TIMEOUT_S
    assert command_timeout_s(
        "trajectory_replay",
        {"samples": [{"t": 0}, {"t": 10}], "speed": True}) == COMMAND_TIMEOUT_S


def test_command_timeout_adds_budget_for_gripper_events() -> None:
    base = _trajectory_params(10.0, 1.0)
    events = [
        {"sampleIndex": 0, "action": "grasp", "forceN": 20},
        {"sampleIndex": 1, "action": "release"},
    ]
    # 10s + 60s headroom + 2 * (60s event timeout + 10s headroom) = 210s
    assert command_timeout_s(
        "trajectory_replay", {**base, "events": events}
    ) == pytest.approx(210.0)
    assert command_timeout_s(
        "trajectory_replay", {**base, "events": []}
    ) == pytest.approx(70.0)
    # Malformed events list adds no budget (validation rejects it later).
    assert command_timeout_s(
        "trajectory_replay", {**base, "events": "nope"}
    ) == pytest.approx(70.0)


def test_ws_move_path_uses_the_longer_command_timeout(monkeypatch) -> None:
    """传输层对 `move_path` 必须套更长的预算, 不能按 60s 超时先回失败。"""
    import litearm_studio_daemon.server as server_mod

    session, app = _client()
    release = threading.Event()
    try:
        monkeypatch.setattr(server_mod, "MOVE_PATH_COMMAND_TIMEOUT_S", 0.05)

        def fake_execute(m, p=None, *, on_event=None, trace=None):
            if m == "move_path":
                release.wait(2.0)
            return None

        session.execute = fake_execute  # type: ignore[method-assign]
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()               # hello
                ws.receive_json()               # conn
                ws.receive_json()               # log_meta
                ws.send_json({"t": "cmd", "id": 3, "m": "move_path",
                              "p": {"poses": [[0.3, 0.0, 0.4, 0.0, 0.0, 0.0]]}})
                try:
                    res = await_response(ws)
                    assert res["id"] == 3
                    assert res["ok"] is False
                    assert res["err"]["kind"] == "CommandTimeoutError"
                    assert res["err"]["method"] == "move_path"
                finally:
                    # 放掉仍在后台线程里等着的假 execute, 免得事件循环收尾时陪等。
                    release.set()
    finally:
        release.set()
        session.close()


def test_ws_estop_does_not_wait_for_a_command_in_flight() -> None:
    """急停帧不许等在途命令 —— 传输层曾经是另一半瓶颈。

    ⚠ 原来 `handle_ws` 处理一条上行帧时 `await self._on_upstream(...)`, 于是
    `receive_text` 也一起被挡住: 运动命令在跑时, **急停帧根本读不出来**。现在降能量
    帧旁路到独立任务, 与在途命令并行; 这条用例钉住「急停的 res 先回」。
    """
    session, app = _client()
    try:
        def fake_execute(m, p=None, *, on_event=None, trace=None):
            # `trace` 是服务端为这次连接绑定的 trace id (见 `Daemon._traced_execute`)。
            # 假件必须接受它: 少了这个参数, 注入会以 TypeError 的形式静默变成
            # "命令失败", 而这条用例真正想钉的是「急停不排队」。
            if m == "movej":
                time.sleep(0.5)
            return None

        session.execute = fake_execute  # type: ignore[method-assign]
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()               # hello
                ws.receive_json()               # conn
                ws.receive_json()               # log_meta
                ws.send_json({"t": "cmd", "id": 1, "m": "movej",
                              "p": {"q": [0.1] * 7}})
                ws.send_json({"t": "cmd", "id": 2, "m": "estop", "p": {}})
                first = await_response(ws)
                assert first["t"] == "res"
                assert first["id"] == 2, (
                    f"急停应先在途命令返回, 实际先回的是 id={first['id']}")
    finally:
        session.close()


def test_ws_pose_read_does_not_wait_for_a_command_in_flight() -> None:
    """位姿轮询不许排在在途运动后面 —— 否则运动期间 UI 的 X/Y/Z 冻结。

    ⚠ 光给 daemon 加只读执行器是不够的: WS 这边每个客户端只有**一条**有序 worker,
    它 `await` 着 `movej` 时, 后面的 `get_tcp` 根本取不出来。只读帧必须像急停一样
    旁路到独立任务, 与运动并行。
    """
    session, app = _client()
    try:
        def fake_execute(m, p=None, *, on_event=None, trace=None):
            if m == "movej":
                time.sleep(0.5)
            if m == "get_tcp":
                return [0.3, 0.0, 0.4, 0.0, 0.0, 0.0]
            return None

        session.execute = fake_execute  # type: ignore[method-assign]
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()               # hello
                ws.receive_json()               # conn
                ws.receive_json()               # log_meta
                ws.send_json({"t": "cmd", "id": 1, "m": "movej",
                              "p": {"q": [0.1] * 7}})
                ws.send_json({"t": "cmd", "id": 2, "m": "get_tcp", "p": {}})
                first = await_response(ws)
                assert first["t"] == "res"
                assert first["id"] == 2, (
                    f"位姿读取应先在途运动返回, 实际先回的是 id={first['id']}")
                assert first["v"] == [0.3, 0.0, 0.4, 0.0, 0.0, 0.0]
    finally:
        session.close()


def test_ws_stop_jog_does_not_wait_for_a_command_in_flight() -> None:
    """松手停止不许排在续段 `movel` 后面 —— 否则"松手即停"仍然是假的。"""
    session, app = _client()
    try:
        def fake_execute(m, p=None, *, on_event=None, trace=None):
            if m == "movel":
                time.sleep(0.5)
            return None

        session.execute = fake_execute  # type: ignore[method-assign]
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()               # hello
                ws.receive_json()               # conn
                ws.receive_json()               # log_meta
                ws.send_json({"t": "cmd", "id": 1, "m": "movel",
                              "p": {"pose": [0.3, 0.0, 0.4, 0.0, 0.0, 0.0]}})
                ws.send_json({"t": "cmd", "id": 2, "m": "stop_jog", "p": {}})
                first = await_response(ws)
                assert first["t"] == "res"
                assert first["id"] == 2, (
                    f"stop_jog 应先在途 movel 返回, 实际先回的是 id={first['id']}")
    finally:
        session.close()


def test_ws_trajectory_stop_does_not_wait_for_a_replay_in_flight() -> None:
    """`trajectory_stop` 必须绕开有序队列 —— 否则停止排在几分钟的回放后面。"""
    session, app = _client()
    started = threading.Event()

    def fake_execute(m, p=None, *, on_event=None, trace=None):
        if m == "trajectory_replay":
            started.set()
            time.sleep(0.25)
            return {"frames": 1, "lateTicks": 0, "elapsedMs": 10,
                    "interrupted": False, "total": 2}
        if m == "trajectory_stop":
            return {"stopped": True}
        return None

    session.execute = fake_execute  # type: ignore[method-assign]
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()               # hello
                ws.receive_json()               # conn
                ws.receive_json()               # log_meta
                ws.send_json({"t": "cmd", "id": 1, "m": "trajectory_replay",
                              "p": {"samples": [
                                  {"t": 0.0, "q": [0.0] * 7,
                                   "dq": [0.0] * 7},
                                  {"t": 0.1, "q": [0.0] * 7,
                                   "dq": [0.0] * 7}]}})
                assert started.wait(2.0)
                ws.send_json({"t": "cmd", "id": 2, "m": "trajectory_stop",
                              "p": {}})
                first = await_response(ws)
                assert first["t"] == "res"
                assert first["id"] == 2, (
                    f"trajectory_stop 应先在途回放返回, 实际先回的是 id={first.get('id')}")
                assert first["v"] == {"stopped": True}
    finally:
        session.close()


def test_ws_trajectory_replay_error_carries_replay_fields() -> None:
    """WS 错误应答里要带 stage/sampleIndex/sampleTotal/elapsedMs 与 cause 字段。"""
    session, app = _client()

    def fake_execute(m, p=None, *, on_event=None, trace=None):
        if m == "trajectory_replay":
            raise TrajectoryReplayError(
                "回放失败", stage="stream", sample_index=5, sample_total=10,
                elapsed_ms=250,
                cause=ValueError("boom"))
        return None

    session.execute = fake_execute  # type: ignore[method-assign]
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()               # hello
                ws.receive_json()               # conn
                ws.receive_json()               # log_meta
                ws.send_json({"t": "cmd", "id": 9, "m": "trajectory_replay",
                              "p": {"samples": [
                                  {"t": 0.0, "q": [0.0] * 7,
                                   "dq": [0.0] * 7},
                                  {"t": 0.1, "q": [0.0] * 7,
                                   "dq": [0.0] * 7}]}})
                res = await_response(ws)
                assert res["ok"] is False
                err = res["err"]
                assert err["kind"] == "TrajectoryReplayError"
                assert err["method"] == "trajectory_replay"
                assert err["stage"] == "stream"
                assert err["sampleIndex"] == 5
                assert err["sampleTotal"] == 10
                assert err["elapsedMs"] == 250
                assert err["causeKind"] == "ValueError"
                assert err["causeMsg"] == "boom"
    finally:
        session.close()


def test_ws_trajectory_replay_error_carries_gripper_event_fields() -> None:
    """夹爪事件失败的 WS 错误要带 eventIndex/eventTotal/eventAction/eventForceN。"""
    session, app = _client()

    def fake_execute(m, p=None, *, on_event=None, trace=None):
        if m == "trajectory_replay":
            raise TrajectoryReplayError(
                "夹爪夹取失败", stage="gripper", sample_index=5,
                sample_total=10, elapsed_ms=250, event_index=2,
                event_total=3, event_action="grasp", event_force_n=20.0,
                gripper_stopped=True)
        return None

    session.execute = fake_execute  # type: ignore[method-assign]
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()               # hello
                ws.receive_json()               # conn
                ws.receive_json()               # log_meta
                ws.send_json({"t": "cmd", "id": 9, "m": "trajectory_replay",
                              "p": {"samples": [
                                  {"t": 0.0, "q": [0.0] * 7,
                                   "dq": [0.0] * 7},
                                  {"t": 0.1, "q": [0.0] * 7,
                                   "dq": [0.0] * 7}]}})
                res = await_response(ws)
                err = res["err"]
                assert res["ok"] is False
                assert err["stage"] == "gripper"
                assert err["eventIndex"] == 2
                assert err["eventTotal"] == 3
                assert err["eventAction"] == "grasp"
                assert err["eventForceN"] == 20.0
                assert err["gripperStopped"] is True
                assert err["sampleIndex"] == 5
                assert err["sampleTotal"] == 10
    finally:
        session.close()


def test_daemon_wires_the_gripper_into_the_arm_session() -> None:
    """轨迹回放的夹爪事件要从 Daemon 注入的同一个夹爪会话走。"""
    session = Session(port_finder=lambda: None)
    fake_gripper = _FakeGripper()
    app = create_app(session, gripper=fake_gripper, version=VERSION,
                     repo_dist=Path("/nonexistent-ui"))
    try:
        assert session._gripper is fake_gripper
    finally:
        session.close()

    session2 = Session(port_finder=lambda: None)
    app2 = create_app(session2, version=VERSION,
                      repo_dist=Path("/nonexistent-ui"))
    try:
        assert session2._gripper is None
    finally:
        session2.close()
    del app, app2


class _FakeGripper:
    """握手 + 命令都够用的夹爪替身；`execute` 立刻返回。"""

    def add_listener(self, _cb) -> None:
        pass

    def conn_info(self) -> dict:
        return {"status": "connected", "port": "can0"}

    def connected(self) -> bool:
        return True

    def state(self):
        return None

    def heartbeat(self) -> None:
        pass

    def execute(self, _m, _p=None):
        return None


def test_ws_superseding_movej_does_not_wait_for_the_old_movej() -> None:
    """带 `supersede` 的 movej 不许排在旧 movej 后面 —— 否则"允许接管"只在准入层成立。"""
    session, app = _client()
    try:
        def fake_execute(m, p=None, *, on_event=None, trace=None):
            if m == "movej" and not (p or {}).get("supersede"):
                time.sleep(0.5)
            return None

        session.execute = fake_execute  # type: ignore[method-assign]
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.send_json({"t": "cmd", "id": 1, "m": "movej",
                              "p": {"q": [0.1] * 7}})
                ws.send_json({"t": "cmd", "id": 2, "m": "movej",
                              "p": {"q": [0.2] * 7, "supersede": True}})
                first = await_response(ws)
                assert first["t"] == "res"
                assert first["id"] == 2, (
                    f"接管 movej 应先在旧命令返回, 实际先回的是 id={first['id']}")
    finally:
        session.close()


@pytest.mark.parametrize("raw,expected", [
    ('{"t":"cmd","id":1,"m":"movej","p":{"q":[0.1],"supersede":true}}', True),
    ('{"t":"cmd","id":1,"m":"movej_sync","p":{"q":[0.1],"supersede":true}}', True),
    ('{"t":"cmd","id":1,"m":"movej_sync","p":{"q":[0.1]}}', False),
    ('{"t":"cmd","id":1,"m":"movej","p":{"q":[0.1]}}', False),
    ('{"t":"cmd","id":1,"m":"movel","p":{"pose":[0,0,0,0,0,0],"supersede":true}}', False),
    ('{"t":"cmd","id":1,"m":"movej"}', False),
    ("这不是 JSON", False),
])
def test_supersede_frame_detection(raw: str, expected: bool) -> None:
    assert _is_supersede_frame(raw) is expected


def test_ws_gripper_command_does_not_wait_for_an_arm_command() -> None:
    """夹爪命令必须有自己的有序 worker —— 不许排在臂运动后面 (issue #250)。"""
    session = Session(port_finder=lambda: None)
    app = create_app(session, gripper=_FakeGripper(), version=VERSION,
                     repo_dist=Path("/nonexistent-ui"))
    try:
        def fake_execute(m, p=None, *, on_event=None, trace=None):
            if m == "movej":
                time.sleep(0.5)
            return None

        session.execute = fake_execute  # type: ignore[method-assign]
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.send_json({"t": "cmd", "id": 1, "m": "movej",
                              "p": {"q": [0.1] * 7}})
                ws.send_json({"t": "cmd", "id": 2, "m": "gripper.open", "p": {}})
                first = await_response(ws)
                assert first["t"] == "res"
                assert first["id"] == 2, (
                    f"夹爪命令应先在途运动返回, 实际先回的是 id={first['id']}")
    finally:
        session.close()


@pytest.mark.parametrize("raw,expected", [
    ('{"t":"cmd","id":1,"m":"gripper.open","p":{}}', True),
    ('{"t":"cmd","id":1,"m":"gripper.stop","p":{}}', True),
    ('{"t":"cmd","id":1,"m":"movej","p":{}}', False),
    ('{"t":"connect"}', False),
    ("这不是 JSON", False),
])
def test_gripper_frame_detection(raw: str, expected: bool) -> None:
    assert _is_gripper_frame(raw) is expected


@pytest.mark.parametrize("raw,expected", [
    ('{"t":"cmd","id":1,"m":"get_tcp","p":{}}', True),
    ('{"t":"cmd","id":1,"m":"stop_jog","p":{}}', True),
    ('{"t":"cmd","id":1,"m":"trajectory_stop","p":{}}', True),
    ('{"t":"cmd","id":1,"m":"trajectory_replay","p":{}}', False),
    ('{"t":"cmd","id":1,"m":"movej","p":{}}', False),
    ('{"t":"cmd","id":1,"m":"estop","p":{}}', False),   # 安全帧走另一条判据
    ('{"t":"connect"}', False),
    ("这不是 JSON", False),
])
def test_parallel_frame_detection(raw: str, expected: bool) -> None:
    assert _is_parallel_frame(raw) is expected


@pytest.mark.parametrize("raw,expected", [
    ('{"t":"cmd","id":1,"m":"estop","p":{}}', True),
    ('{"t":"cmd","id":1,"m":"disable","p":{}}', True),
    ('{"t":"cmd","id":1,"m":"movej","p":{}}', False),   # 运动不进旁路
    ('{"t":"cmd","id":1,"m":"zero_g_stop","p":{}}', False),  # 会改会话状态, 不进旁路
    ('{"t":"connect"}', False),
    ("这不是 JSON", False),                              # 坏帧按普通帧处理
    ('["not","a","dict"]', False),
])
def test_energy_down_frame_detection(raw: str, expected: bool) -> None:
    assert _is_energy_down_frame(raw) is expected


# ------------------------------------------------------------------ 命令行

def test_cli_defaults() -> None:
    args = build_parser().parse_args([])
    assert args.fake is False
    assert args.port is None
    assert args.host == "127.0.0.1"
    assert args.http_port == 8765
    assert args.ui_dir is None
    assert args.no_open is False
    assert args.no_reconnect is False       # 默认断线后自愈 (#48)


def test_cli_no_reconnect_flag() -> None:
    """`--no-reconnect` 是"断了就停在那儿、别自己去重连"的显式逃生口 (#48)。"""
    assert build_parser().parse_args(["--no-reconnect"]).no_reconnect is True


def test_cli_fake_flag_and_port_override() -> None:
    args = build_parser().parse_args(["--fake", "--port", "/dev/ttyACM9", "--no-open"])
    assert args.fake is True
    assert args.port == "/dev/ttyACM9"
    assert args.no_open is True


def test_cli_fake_unactivated_requires_fake(capsys) -> None:
    """组合无意义就明确报错: 用户以为"未激活的假设备"起来了, 实际会去连真硬件。"""
    assert main(["--fake-unactivated"]) == 2
    assert "--fake" in capsys.readouterr().err


def test_cli_fake_unactivated_parses_with_fake() -> None:
    args = build_parser().parse_args(["--fake", "--fake-unactivated"])
    assert args.fake is True and args.fake_activated is False
    # 默认仍是"已激活的假设备" —— 不给开关就不改变老行为。
    assert build_parser().parse_args(["--fake"]).fake_activated is True


# ------------------------------------------------- 复用已经在跑的实例 (issue #75)

def _serve_must_not_run(monkeypatch, cli):
    """把 `serve` 换成哨兵: 走到它就说明**又起了一个守护进程**, 正是 #75 的缺陷。"""
    class _Started(Exception):
        pass

    async def _serve(*args, **kwargs):
        raise _Started()

    monkeypatch.setattr(cli, "serve", _serve)
    return _Started


def test_main_reuses_the_running_instance_instead_of_starting_a_second(
        monkeypatch, capsys) -> None:
    """再启动一次, 不该另起一个连不上机械臂的会话 (串口被上一个进程独占)。

    ⚠ 探测本身由 `test_instance.py` 钉住; 这里替换掉它, 断言的是**启动路径的走向**:
    没走到 `serve`, 就没有第二个守护进程。
    """
    from litearm_studio_daemon import __main__ as cli

    _serve_must_not_run(monkeypatch, cli)
    monkeypatch.setattr(cli, "find_running", lambda *a, **k: "http://127.0.0.1:8765/")
    monkeypatch.setattr(cli, "focus_running", lambda url: True)

    assert cli.main(["--no-open"]) == 0
    assert "复用它" in capsys.readouterr().out


def test_main_raises_the_running_window_instead_of_opening_a_second_one(
        monkeypatch, capsys) -> None:
    """复用时必须**把它的窗口抬到前面**。

    窗口现在由那个进程自己拥有 (一个进程一个窗口), 所以第二次启动不再新开窗口 —— 那会
    造出两个窗口指向同一个会话。抬不起来 (旧实例是无界面运行) 时说清楚地址即可。
    """
    from litearm_studio_daemon import __main__ as cli

    _serve_must_not_run(monkeypatch, cli)
    monkeypatch.setattr(cli, "find_running", lambda *a, **k: "http://127.0.0.1:8765/")
    focused: list[str] = []
    monkeypatch.setattr(cli, "focus_running",
                        lambda url: (focused.append(url), True)[1])

    assert cli.main([]) == 0
    assert focused == ["http://127.0.0.1:8765/"]
    assert "抬到前面" in capsys.readouterr().out


def test_main_does_not_touch_windows_when_asked_to_run_without_one(
        monkeypatch, capsys) -> None:
    """`--no-open` 是显式要求无界面 ⇒ 复用也不该去抬窗口, 只把地址打出来。"""
    from litearm_studio_daemon import __main__ as cli

    _serve_must_not_run(monkeypatch, cli)
    monkeypatch.setattr(cli, "find_running", lambda *a, **k: "http://127.0.0.1:8765/")
    focused: list[str] = []
    monkeypatch.setattr(cli, "focus_running", focused.append)

    assert cli.main(["--no-open"]) == 0
    assert focused == []
    assert "http://127.0.0.1:8765/" in capsys.readouterr().out


@pytest.mark.parametrize("argv", [
    ["--port", "/dev/ttyACM9"],
    ["--fake"],
    ["--can-channel", "can1"],
    ["--ui-dir", "/tmp/other-ui"],
    ["--no-gripper"],
])
def test_main_does_not_reuse_when_this_launch_names_a_specific_session(
        monkeypatch, argv) -> None:
    """显式指定了会话形状 ⇒ 连探测都不做, 照常启动。

    ⚠ 复用等于把这些选择**静默丢掉** —— 与 #74 定下的"显式指定的选择不做退让"是同一条
    纪律 (见 `__main__._SESSION_SHAPING`)。
    """
    from litearm_studio_daemon import __main__ as cli

    _Started = _serve_must_not_run(monkeypatch, cli)
    probed: list[dict] = []
    monkeypatch.setattr(cli, "find_running",
                        lambda *a, **k: probed.append(k) or "http://127.0.0.1:8765/")
    monkeypatch.setattr(cli, "build_gripper_session", lambda args: None)

    with pytest.raises(_Started):
        cli.main([*argv, "--no-open"])
    assert probed == [], "显式指定会话形状时不该去探测"


def test_main_probes_for_this_build_on_the_ports_the_picker_would_use(monkeypatch) -> None:
    """探测的入参也要对: 本构建的版本号, 以及与 `pick_free_http_port` 同一个范围。"""
    from litearm_studio_daemon import __main__ as cli, __version__

    seen: dict = {}

    def _find(host, start, tries, *, version, fake=False):
        seen.update(host=host, start=start, tries=tries, version=version, fake=fake)
        return None

    async def _serve(*args, **kwargs):
        return None

    monkeypatch.setattr(cli, "find_running", _find)
    monkeypatch.setattr(cli, "serve", _serve)
    monkeypatch.setattr(cli, "build_gripper_session", lambda args: None)

    assert cli.main(["--no-open"]) == 0
    assert seen == {"host": "127.0.0.1", "start": 8765, "tries": HTTP_PORT_TRIES,
                    "version": __version__, "fake": False}


# ------------------------------------------------------------ 固件升级的帧

def test_ws_receives_firmware_progress_and_result_frames() -> None:
    """升级的进度与终局**必须**能过 WS —— 它们是这条功能唯一的结果通道。

    命令只回一个 job 号就返回（烧录可能几十秒，超过 `COMMAND_TIMEOUT_S`，而且进
    bootloader 之后没有会话可问），所以"界面能不能看到结果"完全取决于两类广播帧
    有没有真的走到客户端。这一条钉的就是那个交付面。
    """
    import base64

    from litearm_studio_daemon.session import Session as _Session

    def rec(off: int, typ: int, data: bytes) -> str:
        body = bytes([len(data), (off >> 8) & 0xFF, off & 0xFF, typ]) + data
        return ":" + (body + bytes([(-sum(body)) & 0xFF])).hex().upper()

    text = (rec(0, 0x04, b"\x08\x00") + "\n"
            + rec(0, 0x00, b"Litearm1.9.0-7J\x00\x00\x00\x00") + "\n:00000001FF\n")

    session = _Session(fake=True, dfu_engine=fake_engine.FakeEngine(steps=2))
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"))
    try:
        assert session.connect() is True
        deadline = time.monotonic() + 5.0
        while not session.connected and time.monotonic() < deadline:
            time.sleep(0.01)
        assert session.connected

        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                assert ws.receive_json()["t"] == "hello"
                assert ws.receive_json()["t"] == "conn"
                assert ws.receive_json()["t"] == "log_meta"

                inspected = session.execute(
                    "firmware_inspect",
                    {"name": "fw.hex",
                     "data": base64.b64encode(text.encode()).decode()})
                job = session.execute(
                    "firmware_upgrade",
                    {"token": inspected["token"], "confirm": True})["job"]

                phases, result = [], None
                end = time.monotonic() + 20.0
                while result is None and time.monotonic() < end:
                    frame = ws.receive_json()
                    if frame["t"] == "firmware_progress":
                        assert frame["job"] == job
                        phases.append(frame["phase"])
                    elif frame["t"] == "firmware_result":
                        result = frame

                assert result is not None, "没收到 firmware_result 帧"
                assert result["ok"] is True, result
                assert result["job"] == job
                # 相位从校验一路走到完成 —— 少了中间任何一段，界面上的进度条都会冻住。
                assert phases[0] == "validate"
                assert "flash" in phases and phases[-1] == "done"
    finally:
        session.close()


# ------------------------------------------------- 慢客户端: 让路时不许挤掉应答 (issue #135)


def _queued(queue) -> list[dict]:
    """把队列里现有的帧倒出来 (顺序 = 入队顺序)。"""
    out: list[dict] = []
    while not queue.empty():
        out.append(queue.get_nowait())
    return out


def test_a_full_queue_never_evicts_a_command_reply() -> None:
    """队列满时让路只挤非 res 的帧 (issue #135)。

    `res` 被挤掉 = 那一头的 `sendRequest` 永远不 settle: 组件停在忙碌态, 而 daemon 已经
    答过那条命令了, 没有任何补救通道。所以队列里同时躺着一条应答与一条状态帧时, 新来的
    `conn` 只许挤后者。
    """
    session, app = _client()
    try:
        daemon = app.state.daemon
        client = _Client(q=asyncio.Queue(maxsize=2))
        client.q.put_nowait({"t": "res", "id": 7, "ok": True, "v": None})
        client.q.put_nowait({"t": "state", "stamp": 0.0, "state": {}})
        daemon.clients.append(client)

        daemon.broadcast({"t": "conn", "connected": True})

        # 顺序保持: 被挤掉的是 state, 应答与新的 conn 都在。
        assert _queued(client.q) == [
            {"t": "res", "id": 7, "ok": True, "v": None},
            {"t": "conn", "connected": True},
        ]
    finally:
        session.close()


def test_a_queue_of_replies_lets_the_new_frame_go_instead() -> None:
    """256 条全是应答时, 让路无处可让 —— 丢新来的那条, 一条回答过的都不动。"""
    session, app = _client()
    try:
        daemon = app.state.daemon
        client = _Client(q=asyncio.Queue(maxsize=2))
        client.q.put_nowait({"t": "res", "id": 1, "ok": True, "v": None})
        client.q.put_nowait({"t": "res", "id": 2, "ok": True, "v": None})
        daemon.clients.append(client)

        daemon.broadcast({"t": "res", "id": 3, "ok": True, "v": None})

        assert [f["id"] for f in _queued(client.q)] == [1, 2]
    finally:
        session.close()


def test_evicting_a_log_frame_for_a_conn_frame_still_counts_it() -> None:
    """让路挤掉的若是日志帧, 必须计数 —— 否则页面上那段空白看着像"什么都没发生"。"""
    session, app = _client()
    try:
        daemon = app.state.daemon
        client = _Client(q=asyncio.Queue(maxsize=2))
        client.q.put_nowait({"t": "log", "seq": 41, "record": {}})
        client.q.put_nowait({"t": "log", "seq": 42, "record": {}})
        daemon.clients.append(client)

        daemon.broadcast({"t": "conn", "connected": True})

        # 挤掉的是最旧的那条日志 (state 帧没有, 于是按"最旧的非 res"挑)。
        assert [f["t"] for f in _queued(client.q)] == ["log", "conn"]
        assert client.dropped_logs == 1
        assert daemon._log_dropped == 1
    finally:
        session.close()


def test_the_uplink_queue_is_bounded_and_evicts_the_oldest() -> None:
    """发得比执行快的客户端, 不能让守护进程把帧无限攒在内存里。

    与下行队列同一条纪律 (有界 + 挤最旧 + 计数)。为什么不靠 `await queue.put()` 阻塞来
    背压: 那会把 `receive_text` 一起挡住, 旁路的安全帧(急停)就进不来了 —— 队列有界的
    代价不许落在"急停永远可达"上。
    """
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=4)
    client = _Client(q=asyncio.Queue(maxsize=4))

    for i in range(4):
        Daemon._enqueue_uplink(queue, client, f"frame-{i}")
    assert client.dropped_uplink == 0

    Daemon._enqueue_uplink(queue, client, "frame-4")

    assert queue.qsize() == 4
    assert client.dropped_uplink == 1
    # 挤掉的是**最旧**的那一条, 其余保序。
    assert [queue.get_nowait() for _ in range(4)] == [
        "frame-1", "frame-2", "frame-3", "frame-4"]


def test_a_frame_that_raises_does_not_kill_the_drain_worker() -> None:
    """一条帧的意外异常不许带走整条 worker。

    worker 一死, 这条连接的命令就再没有消费者: 客户端只会等到自己的 75s 超时, 而守护
    进程这边一条记录都没有 —— 一次看不见的哑掉。兜底必须是"留下痕迹, 继续消费"。

    ⚠ "继续消费"只是兜底的一半 (issue #213): 那条帧自己也得收到一条 `res`, 见下面两条
    用例 —— 只记日志的话, 被救下的那条命令仍然是一次**看不见的哑掉**, 只是这次哑的
    是操作员而不是连接。
    """
    seen: list[str] = []

    class Stub:
        async def _on_upstream(self, ws, client, raw, trace_id=None, execute=None):
            if raw == "boom":
                raise RuntimeError("帧处理炸了")
            seen.append(raw)

        async def _answer_rescued_frame(self, ws, client, raw, exc):
            seen.append(f"救下: {raw}")

    async def run() -> None:
        queue: asyncio.Queue[str] = asyncio.Queue()
        queue.put_nowait("boom")
        queue.put_nowait("after")
        worker = asyncio.create_task(
            Daemon._drain(Stub(), object(), _Client(q=asyncio.Queue()), queue))
        try:
            for _ in range(200):
                if seen:
                    break
                await asyncio.sleep(0.01)
        finally:
            worker.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await worker

    asyncio.run(run())
    # 两条都在: 被救下的那条留下了痕迹, 后一条照常处理 (worker 没死)。
    assert seen == ["救下: boom", "after"]


def test_a_rescued_frame_answers_the_client_with_its_own_id() -> None:
    """被兜底救下的那条帧必须回 `res`, 且 `id` 取自**原始帧**。

    客户端结算一条命令的唯一依据是同 `id` 的 `res` (`src/lib/arm/socket.ts` 的
    `_resolvePending`, `id` 还得是数字): 不回就只剩它自己的 75 s 超时。`id` 不能从
    异常里取 —— 异常可能发生在 `_on_upstream` 解析出它之前, 所以这里给的是 stub 里
    根本看不见 `id` 的抛异常件 (issue #213)。
    """
    sent: list[dict] = []

    class Stub:
        # 复用真实实现, 只把出口 `_send_direct` 换成收帧件 —— 要钉的正是它从原始帧里
        # 取 id/m 的那几步。
        _answer_rescued_frame = Daemon._answer_rescued_frame

        async def _on_upstream(self, ws, client, raw, trace_id=None, execute=None):
            raise RuntimeError("帧处理炸了")

        async def _send_direct(self, ws, client, message):
            sent.append(message)

    async def run() -> None:
        queue: asyncio.Queue[str] = asyncio.Queue()
        queue.put_nowait(json.dumps({"t": "cmd", "id": 7, "m": "enable"}))
        worker = asyncio.create_task(
            Daemon._drain(Stub(), object(), _Client(q=asyncio.Queue()), queue))
        try:
            for _ in range(200):
                if sent:
                    break
                await asyncio.sleep(0.01)
        finally:
            worker.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await worker

    asyncio.run(run())
    assert len(sent) == 1
    frame = sent[0]
    assert frame["t"] == "res"
    assert frame["id"] == 7
    assert frame["ok"] is False
    assert frame["err"]["kind"] == "RuntimeError"
    assert frame["err"]["method"] == "enable"


def test_a_command_whose_value_cannot_be_serialised_still_gets_a_res() -> None:
    """命令**已经执行完**、只有返回值编不出来时, 那条应答也不能消失。

    `jsonable` 认不出的类型退回 `repr` (它**不抛**), 但它自己会炸: 自引用的 list 让
    递归没有出口。异常从 `_run_command` 冒到 `_drain` 的兜底 —— 于是命令跑了、应答
    没了, 界面空转到 75 s, 而操作员无从知道那次点按到底生效没有。
    """
    session, app = _client()
    try:
        daemon = app.state.daemon
        client = _Client(q=asyncio.Queue())
        sent: list[dict] = []

        class WS:
            async def send_text(self, payload: str) -> None:
                sent.append(json.loads(payload))

        cyclic: list = []
        cyclic.append(cyclic)

        async def run() -> None:
            queue: asyncio.Queue[str] = asyncio.Queue()
            queue.put_nowait(json.dumps({"t": "cmd", "id": 5, "m": "read_all"}))
            worker = asyncio.create_task(
                Daemon._drain(daemon, WS(), client, queue,
                              execute=lambda *a, **k: cyclic))
            try:
                for _ in range(200):
                    if sent:
                        break
                    await asyncio.sleep(0.01)
            finally:
                worker.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await worker

        asyncio.run(run())

        assert len(sent) == 1
        assert sent[0]["t"] == "res" and sent[0]["id"] == 5 and sent[0]["ok"] is False
        assert sent[0]["err"]["method"] == "read_all"
    finally:
        session.close()
