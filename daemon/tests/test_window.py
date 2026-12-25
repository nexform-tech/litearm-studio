"""应用窗口与"关窗即退出"的生命周期单测。

这个文件钉住的是**整个改造的两个验收点**:

1. 关掉窗口 ⇒ 服务停 + 会话收尾 (释放串口)。§"关窗即退出" 一节用真 uvicorn 起在
   真端口上跑完整条路径, 只把 GUI 换成假件 —— CI 没有显示器, 也不装 GUI 依赖。
2. 窗口认祖归宗 ⇒ WM_CLASS / desktopFileName / 桌面条目的 `StartupWMClass` 三处同一个值。
   §"窗口身份" 一节钉住前两处, `packaging/tests/test_deb.py` 钉住第三处。

⚠ GUI 依赖是**软依赖**: 装不了 PyGObject/Qt 的机器照样要能 import 这个包并跑无界面模式。
§"软依赖" 一节用一个干净的子进程验证这一点 (import 会污染本进程, 不能在这里量)。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import subprocess
import sys
import types
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest

from litearm_studio_daemon import updates, window
from litearm_studio_daemon.obs import schema
from litearm_studio_daemon.server import create_app, serve
from litearm_studio_daemon.session import Session


# ------------------------------------------------------------------ 假件

class _FakeShownEvent:
    """pywebview `Window.events.shown` 的最小替身: 只支持注册与触发。"""

    def __init__(self) -> None:
        self.handlers: list = []

    def __iadd__(self, handler):
        self.handlers.append(handler)
        return self

    def fire(self) -> None:
        for handler in list(self.handlers):
            handler()


class _FakeWindow:
    """pywebview 的 `Window`: 只记下被调了哪些方法, 以及对话框拿到了什么参数。"""

    def __init__(self, chosen: str | None = None, raw_result: Any = None) -> None:
        self.calls: list[str] = []
        #: 每次 `create_file_dialog` 的入参。
        self.dialogs: list[dict] = []
        #: 对话框"返回"的路径; `None` = 操作员点了取消。
        self.chosen = chosen
        #: 直接给定对话框的返回值 —— 用来造 pywebview 那些别扭的形状 (`(None,)`)。
        self.raw_result = raw_result
        self.uid = "probe-window"
        #: 更新健康标记靠它: 只有窗口**真正显示**时 backend 才会 set。
        #: `before_show` / `closing` 是渲染进程崩溃自愈挂的两个事件 (见 window.py)。
        self.events = types.SimpleNamespace(
            shown=_FakeShownEvent(),
            before_show=_FakeShownEvent(),
            closing=_FakeShownEvent(),
            closed=_FakeShownEvent(),
        )
        #: 崩溃自愈走这两个入口: 重新加载界面 URL / 加载静态恢复提示页。
        self.loaded_urls: list[str] = []
        self.loaded_html: list[str] = []

    def restore(self) -> None:
        self.calls.append("restore")

    def show(self) -> None:
        self.calls.append("show")

    def destroy(self) -> None:
        self.calls.append("destroy")

    def load_url(self, url: str) -> None:
        self.calls.append("load_url")
        self.loaded_urls.append(url)

    def load_html(self, html: str) -> None:
        self.calls.append("load_html")
        self.loaded_html.append(html)

    def create_file_dialog(self, dialog_type, directory, allow_multiple, save_filename,
                           file_types):
        self.dialogs.append({"dialog_type": dialog_type, "directory": directory,
                             "allow_multiple": allow_multiple,
                             "save_filename": save_filename,
                             "file_types": file_types})
        if self.raw_result is not None:
            return self.raw_result
        return None if self.chosen is None else (self.chosen,)


class _FakeWebview:
    """足够真的 pywebview —— `run_window` 只用这几个入口。"""

    #: 真 pywebview 里 `FileDialog` 是 `IntEnum`, 这里只用到 `SAVE`、`OPEN` 与 `FOLDER`。
    FileDialog = types.SimpleNamespace(SAVE=30, OPEN=20, FOLDER=10)

    def __init__(self) -> None:
        self.created: dict = {}
        self.started: dict = {}
        #: 与真的 `webview.settings` 一样是**可变**的开关表 (已有的键可以改)。
        self.settings = {"ALLOW_DOWNLOADS": False}
        self.window = _FakeWindow()

    def create_window(self, title, **kwargs):
        self.created = {"title": title, **kwargs}
        return self.window

    def start(self, **kwargs):
        # 两个后端都是在 `start()` 建视图时读 `ALLOW_DOWNLOADS` 的, 所以"设没设"要在
        # 这一刻量 —— start 之后再设等于没设。
        # `LD_LIBRARY_PATH` 也在这一刻量：WebKit 的渲染子进程是 start() 里才 spawn 的，
        # 环境必须在它之前清掉包内目录。
        self.started = {**kwargs, "allow_downloads": self.settings["ALLOW_DOWNLOADS"],
                        "ld_library_path": os.environ.get("LD_LIBRARY_PATH")}
        # GTK 后端的 `BrowserView.__init__` 在 `webview.start()` 里、`load_uri()` 之前
        # 同步触发 before_show —— 窗口层就是靠这一刻挂上 WebKit 的崩溃信号。
        self.window.events.before_show.fire()


class _Handle:
    """调用方拿到的窗口把手 —— 这里只关心它被调用了几次。"""

    def __init__(self) -> None:
        self.raised = 0
        self.shown_callbacks: list = []

    def raise_window(self) -> None:
        self.raised += 1

    def on_shown(self, callback) -> None:
        self.shown_callbacks.append(callback)

    def fire_shown(self) -> None:
        for callback in list(self.shown_callbacks):
            callback()


# ------------------------------------------------------------------ 软依赖

def test_importing_the_daemon_does_not_pull_in_pywebview() -> None:
    """装不了 GUI 栈的机器必须还能 import 这个包 (CI 与台架就是这种机器)。

    在干净子进程里量: 本进程早就 import 过别的模块, 在进程内看 `sys.modules` 说不清。
    """
    code = (
        "import sys\n"
        "import litearm_studio_daemon.server\n"
        "import litearm_studio_daemon.__main__\n"
        "raise SystemExit(1 if 'webview' in sys.modules else 0)\n"
    )
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr


def test_a_missing_backend_says_what_to_install(monkeypatch) -> None:
    """没有后端要说清楚装什么 —— 不是静默退回无界面。

    ⚠ 两条路都要给出来: 借系统的 GTK (小) 与自带内核的 Qt (大)。只说前者会让装不上
    apt 包的机器无从下手, 只说后者会让人白白多背 200 MB。

    `sys.modules[...] = None` 是让 `import webview` 抛 ImportError 的标准做法。
    """
    monkeypatch.setitem(sys.modules, "webview", None)
    with pytest.raises(window.WindowUnavailable) as excinfo:
        window.run_window("http://127.0.0.1:1/", on_ready=lambda handle: None)
    message = str(excinfo.value)
    assert "python3-gi" in message and "gir1.2-webkit2-4.1" in message
    assert "daemon[ui-qt]" in message
    assert "--no-open" in message


# ------------------------------------------------------------------ LD_LIBRARY_PATH

def test_drops_the_frozen_bundle_from_ld_library_path(monkeypatch, tmp_path) -> None:
    """包内目录必须从 LD_LIBRARY_PATH 摘掉，但别碰系统路径。

    PyInstaller 把 `_MEIPASS` 放在最前面，WebKit 的渲染子进程继承它之后会装到
    包内的 libdbus/libcrypto/...，与系统 WebKit 期望的版本对不上，Signal 11。
    """
    bundle = tmp_path / "_internal"
    bundle.mkdir()
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setenv("LD_LIBRARY_PATH", f"/usr/lib:{bundle}:/opt/lib")

    window._drop_bundle_from_ld_library_path()

    assert os.environ["LD_LIBRARY_PATH"] == "/usr/lib:/opt/lib"


def test_unsets_ld_library_path_when_only_the_bundle_was_there(monkeypatch,
                                                               tmp_path) -> None:
    bundle = tmp_path / "_internal"
    bundle.mkdir()
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setenv("LD_LIBRARY_PATH", str(bundle))

    window._drop_bundle_from_ld_library_path()

    assert "LD_LIBRARY_PATH" not in os.environ


def test_leaves_ld_library_path_alone_outside_a_frozen_bundle(monkeypatch) -> None:
    monkeypatch.delattr(sys, "_MEIPASS", raising=False)
    monkeypatch.setenv("LD_LIBRARY_PATH", "/usr/lib:/opt/lib")

    window._drop_bundle_from_ld_library_path()

    assert os.environ["LD_LIBRARY_PATH"] == "/usr/lib:/opt/lib"


def test_sanitise_skips_a_forced_qt_backend(monkeypatch, tmp_path) -> None:
    """`PYWEBVIEW_GUI=qt` 时连探都不探，包内路径原样留着。"""
    bundle = tmp_path / "_internal"
    bundle.mkdir()
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setenv("LD_LIBRARY_PATH", f"{bundle}:/usr/lib")
    monkeypatch.setenv("PYWEBVIEW_GUI", "qt")

    window._sanitise_ld_library_path_for_the_renderer()

    assert os.environ["LD_LIBRARY_PATH"] == f"{bundle}:/usr/lib"


# ------------------------------------------------------------------ 打开窗口

def test_run_window_sanitises_ld_library_path_before_start(monkeypatch,
                                                           tmp_path) -> None:
    """窗口启动前必须已经把包内目录摘掉 —— 子进程是在 start() 里 spawn 的。"""
    fake = _FakeWebview()
    bundle = tmp_path / "_internal"
    bundle.mkdir()
    monkeypatch.setitem(sys.modules, "webview", fake)
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setenv("LD_LIBRARY_PATH", f"{bundle}:/usr/lib")
    monkeypatch.setattr(window, "_will_use_gtk", lambda: True)

    window.run_window("http://127.0.0.1:8765/", on_ready=lambda handle: None)

    assert fake.started["ld_library_path"] == "/usr/lib"


def test_run_window_leaves_ld_library_path_alone_for_qt(monkeypatch,
                                                        tmp_path) -> None:
    """Qt 后端自带 QtWebEngine，它的 Qt 库就在 `_internal` 里 —— 不能清。"""
    fake = _FakeWebview()
    bundle = tmp_path / "_internal"
    bundle.mkdir()
    monkeypatch.setitem(sys.modules, "webview", fake)
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setenv("LD_LIBRARY_PATH", f"{bundle}:/usr/lib")
    monkeypatch.setattr(window, "_will_use_gtk", lambda: False)

    window.run_window("http://127.0.0.1:8765/", on_ready=lambda handle: None)

    assert fake.started["ld_library_path"] == f"{bundle}:/usr/lib"


def test_run_window_points_at_the_daemon_and_hands_back_a_handle(monkeypatch,
                                                                 tmp_path) -> None:
    """窗口要指向**我们自己的**地址, 图标要用我们的 PNG, 并且交回一个把手。"""
    fake = _FakeWebview()
    icon = tmp_path / "logo.png"
    icon.write_bytes(b"\x89PNG\r\n\x1a\n")
    monkeypatch.setitem(sys.modules, "webview", fake)
    monkeypatch.setenv("LITEARM_STUDIO_ICON", str(icon))

    handles: list = []
    window.run_window("http://127.0.0.1:8765/", on_ready=handles.append)

    assert fake.created["title"] == window.APP_NAME
    assert fake.created["url"] == "http://127.0.0.1:8765/"
    assert tuple(fake.created["min_size"]) == window.WINDOW_MIN_SIZE
    # ⚠ `icon` 是 start() 的参数而不是 create_window() 的。
    assert fake.started["icon"] == str(icon)
    # ⚠ 窗口必须**给存储**: pywebview 的默认值是 `private_mode=True`, 那会让界面自己
    # 存的东西一样都不留 (速度、夹持力、主题、指标、遥测保留上限与那份 IndexedDB),
    # 每次启动回到出厂值 —— 而界面的持久化是产品行为。它同时是"存储不可用"这个温床的
    # 源头, 而存储不可用会让 `localStorage` 抛异常 (前端已另行防护)。
    assert fake.started["private_mode"] is False
    assert str(fake.started["storage_path"]).endswith("webview")
    assert len(handles) == 1
    handles[0].raise_window()
    assert fake.window.calls == ["restore", "show"]


# ------------------------------------------------------------------ 导出存到哪

def test_run_window_hands_downloads_to_the_host(monkeypatch) -> None:
    """⚠ 窗口宿主**必须**接管下载, 否则导出按钮按下去什么都不会发生。

    pywebview 的 `ALLOW_DOWNLOADS` 默认 `False`, 而它管的不是"允不允许下载", 是
    **宿主接不接管**: 默认值下 GTK 永远不弹保存对话框 (WebKit 自己默默写进下载目录,
    写不进去就取消), Windows 的 WebView2 直接被 `args.Cancel = True` 取消。issue #104
    报的"按了导出没反应"就是这半边。

    量的是 `start()` **那一刻**的值 —— 后端在建视图时读它。
    """
    fake = _FakeWebview()
    monkeypatch.setitem(sys.modules, "webview", fake)
    monkeypatch.setenv("LITEARM_STUDIO_ICON", "")

    handles: list = []
    window.run_window("http://127.0.0.1:8765/", on_ready=handles.append)

    assert fake.started["allow_downloads"] is True


def test_close_window_destroys_the_window() -> None:
    """更新安装完成后由 daemon 自己关窗 —— 这是"关窗即退出"的正常路径。"""
    fake = _FakeWindow()
    handle = window.WindowHandle(fake, save_dialog=30, open_dialog=20)

    handle.close_window()

    assert "destroy" in fake.calls


def test_on_shown_waits_for_the_backend_to_actually_show_the_window() -> None:
    """健康标记挂在 `shown` 上 —— 建好窗口对象 ≠ GUI 起来了。

    这正是 v0.25.0 那类"新版本窗口打不开"的失败: `run_window` 的 `on_ready` 在
    `webview.start()` 之前, 后端初始化失败时窗口对象已经有了。更新 helper 只认
    `shown` 之后的健康标记, 所以坏版本会被回滚而不是被保留。
    """
    fake = _FakeWindow()
    handle = window.WindowHandle(fake, save_dialog=30, open_dialog=20)
    called: list = []

    handle.on_shown(lambda: called.append("shown"))

    assert called == []                       # 只是建了个窗口对象
    fake.events.shown.fire()
    assert called == ["shown"]                # backend 真的显示了它


def test_ask_save_path_offers_our_filename_in_a_directory_that_exists(monkeypatch,
                                                                     tmp_path) -> None:
    """保存对话框要预填**我们**的文件名, 并且从一个真实存在的目录开始。

    ⚠ 目录只在磁盘上存在时才能交给对话框: pywebview 会把不存在的目录换成空串, 而
    GTK 那一路更糟 —— 它把 `None` 直接塞给 `GtkFileChooser.set_current_folder`, 抛
    `TypeError`, 对话框根本弹不出来 (没有 `user-dirs.dirs` 的机器就是这样)。
    """
    monkeypatch.setattr(window.Path, "home", classmethod(lambda cls: tmp_path))
    (tmp_path / "Downloads").mkdir()
    handle = window.WindowHandle(_FakeWindow(chosen=str(tmp_path / "picked.jsonl")),
                                 save_dialog=30, open_dialog=20)

    chosen = handle.ask_save_path("litearm-logs-2026.jsonl")

    assert chosen == str(tmp_path / "picked.jsonl")
    dialog = handle._window.dialogs[-1]
    assert dialog["dialog_type"] == 30  # FileDialog.SAVE
    assert dialog["save_filename"] == "litearm-logs-2026.jsonl"
    assert dialog["allow_multiple"] is False
    assert Path(dialog["directory"]).is_dir()


def test_ask_open_path_picks_a_json_from_the_directory_it_was_pointed_at(
        monkeypatch, tmp_path) -> None:
    """打开对话框 (设置页的"浏览…") 要弹 `FileDialog.OPEN`, 单文件, 加 `*.json` 过滤。

    它问的是控制机上**已经存在**的一份标定 —— 页面给不出这个路径, 所以由持有窗口的
    这一侧去问, 并从页面给的目录开始。
    """
    monkeypatch.setattr(window.Path, "home", classmethod(lambda cls: tmp_path))
    (tmp_path / "Downloads").mkdir()
    calib_dir = tmp_path / "calibrations"
    calib_dir.mkdir()
    handle = window.WindowHandle(_FakeWindow(chosen=str(calib_dir / "can0.json")),
                                 save_dialog=30, open_dialog=20)

    chosen = handle.ask_open_path(str(calib_dir))

    assert chosen == str(calib_dir / "can0.json")
    dialog = handle._window.dialogs[-1]
    assert dialog["dialog_type"] == 20  # FileDialog.OPEN
    assert dialog["allow_multiple"] is False
    assert dialog["directory"] == str(calib_dir)
    assert any("json" in entry for entry in dialog["file_types"])


def test_ask_open_path_filters_by_kind(tmp_path) -> None:
    """`kind` 决定打开对话框的文件过滤器: 缺省 JSON, YAML 与预设各自能选到 `.yaml`。"""
    handle = window.WindowHandle(_FakeWindow(chosen=str(tmp_path / "x")),
                                 save_dialog=30, open_dialog=20)
    for kind, expected in (
        ("json", "JSON (*.json)"),
        ("yaml", "YAML (*.yaml;*.yml)"),
        ("data", "YAML JSON (*.yaml;*.yml;*.json)"),
    ):
        handle.ask_open_path(str(tmp_path), kind)
        assert handle._window.dialogs[-1]["file_types"] == (expected,)


def test_pick_filters_are_valid_for_pywebview() -> None:
    """每个过滤器都要过 pywebview `parse_file_type` 的判据，否则原生对话框会抛 500。

    判据与 `webview.util.parse_file_type` 一致；pywebview 是软依赖，CI 不装它。
    """
    valid = re.compile(r"^([\w ]+)\((\*(?:\.(?:\w+|\*))*(?:;\*(?:\.(?:\w+|\*))*)*)\)$")
    for kind, filters in window.PICK_FILTERS.items():
        for entry in filters:
            assert valid.search(entry), f"{kind}: {entry!r} is not a valid pywebview filter"


def test_ask_open_path_starts_from_a_directory_that_exists_when_not_pointed() -> None:
    """没给起始目录时也要落在一个存在的位置 —— 与保存对话框同一条防线。"""
    handle = window.WindowHandle(_FakeWindow(chosen=None), save_dialog=30, open_dialog=20)
    assert handle.ask_open_path() is None
    assert Path(handle._window.dialogs[-1]["directory"]).is_dir()


def test_ask_save_path_says_nothing_when_the_operator_cancels() -> None:
    """取消 = `None`。上面那层据此一个字都不说 —— 不假装存过, 也不报错。"""
    handle = window.WindowHandle(_FakeWindow(chosen=None), save_dialog=30, open_dialog=20)
    assert handle.ask_save_path("x.jsonl") is None


def test_ask_save_path_rejects_a_dialog_result_without_a_name() -> None:
    """对话框"确认了但没有文件名"时 pywebview 回 `(None,)` —— 它不是路径。

    放过去就会变成字符串 `"None"`, 然后被写成一个名叫 `None` 的文件。
    """
    handle = window.WindowHandle(_FakeWindow(raw_result=(None,)), save_dialog=30,
                                 open_dialog=20)
    assert handle.ask_save_path("x.jsonl") is None


def test_default_export_dir_never_returns_a_missing_path(monkeypatch, tmp_path) -> None:
    """下载目录 → 主目录 → 临时目录, 逐个按"存在"挑; 一个都不存在才轮到临时目录。"""
    monkeypatch.setattr(window.Path, "home", classmethod(lambda cls: tmp_path))
    assert window.default_export_dir() == tmp_path

    (tmp_path / "Downloads").mkdir()
    assert window.default_export_dir() == tmp_path / "Downloads"


def test_windows_dialogs_are_marshalled_to_the_ui_thread(monkeypatch) -> None:
    """⚠ Windows 上必须换到 UI 线程: winforms 的对话框只能在 UI 线程开。

    不换的表现不是报错而是"没有反应" —— pywebview 把跨线程异常吞掉并返回 `None`,
    上面那层只能理解成"操作员取消了"。
    """
    invoked: list = []

    class _Form:
        def Invoke(self, delegate):
            invoked.append(True)
            return delegate()

    instance = _Form()
    winforms = types.ModuleType("webview.platforms.winforms")
    winforms.BrowserView = types.SimpleNamespace(instances={"probe-window": instance})
    platforms = types.ModuleType("webview.platforms")
    system = types.ModuleType("System")
    system.Type = object

    class _Func:
        def __getitem__(self, item):
            return lambda function: function

    system.Func = _Func()
    monkeypatch.setattr(window.sys, "platform", "win32")
    monkeypatch.setitem(sys.modules, "System", system)
    monkeypatch.setitem(sys.modules, "webview.platforms", platforms)
    monkeypatch.setitem(sys.modules, "webview.platforms.winforms", winforms)

    handle = window.WindowHandle(_FakeWindow(chosen="/tmp/x.jsonl"), save_dialog=30,
                                 open_dialog=20)

    assert handle.ask_save_path("x.jsonl") == "/tmp/x.jsonl"
    assert invoked == [True]


def test_a_failed_marshalling_falls_back_to_a_direct_call(monkeypatch) -> None:
    """编组只是"更好": 拿不到后端实例时照旧直接调, 不比不编组更差。"""
    monkeypatch.setattr(window.sys, "platform", "win32")
    for name in ("System", "webview.platforms", "webview.platforms.winforms"):
        monkeypatch.setitem(sys.modules, name, None)

    handle = window.WindowHandle(_FakeWindow(chosen="/tmp/y.jsonl"), save_dialog=30,
                                 open_dialog=20)
    assert handle.ask_save_path("y.jsonl") == "/tmp/y.jsonl"


def test_icon_file_prefers_an_explicit_override(monkeypatch, tmp_path) -> None:
    icon = tmp_path / "logo.png"
    icon.write_bytes(b"x")
    monkeypatch.setenv("LITEARM_STUDIO_ICON", str(icon))
    assert window.icon_file() == str(icon)


def test_icon_file_falls_back_to_the_repo_asset(monkeypatch) -> None:
    """源码直跑时图标就在检出里 —— 别为了找它写下绝对路径。"""
    monkeypatch.delenv("LITEARM_STUDIO_ICON", raising=False)
    found = window.icon_file()
    assert found is not None
    assert found.endswith("assets/icon-png/icon-256.png")


# ------------------------------------------------------------------ 窗口身份

def _install(monkeypatch, name: str, module: types.ModuleType) -> None:
    monkeypatch.setitem(sys.modules, name, module)


def test_window_identity_is_set_on_both_backends(monkeypatch) -> None:
    """GTK 与 Qt 各有一套"我叫什么", 两套都要设成同一个值。

    不设的后果不是报错: 桌面找不到 `litearm-studio.desktop`, 窗口就借用了通用图标 ——
    "能用但就是不对"的那种缺陷, 所以两个后端都钉住。

    ⚠ GTK 那边只有 `set_prgname` 是可用的那一个 —— 它喂 X11 的 WM_CLASS instance 与
    Wayland 的 app id。X11 的 class 那一半由 GTK 自己定 (实测是 `Litearm-studio`),
    `Gdk.set_program_class` 会被 GTK 初始化覆盖, 所以这里**不**钉它。
    """
    seen: dict = {}

    glib = types.SimpleNamespace(
        set_prgname=lambda name: seen.__setitem__("prgname", name),
        set_application_name=lambda name: seen.__setitem__("application_name", name),
    )
    repository = types.ModuleType("gi.repository")
    repository.GLib = glib
    gi = types.ModuleType("gi")
    gi.repository = repository
    _install(monkeypatch, "gi", gi)
    _install(monkeypatch, "gi.repository", repository)

    core = types.SimpleNamespace(
        QCoreApplication=types.SimpleNamespace(
            setApplicationName=lambda name: seen.__setitem__("application_name_qt", name)))
    gui = types.SimpleNamespace(
        QGuiApplication=types.SimpleNamespace(
            setDesktopFileName=lambda name: seen.__setitem__("desktop_file_name", name)))
    qt_core = types.ModuleType("qtpy.QtCore")
    qt_core.QCoreApplication = core.QCoreApplication
    qt_gui = types.ModuleType("qtpy.QtGui")
    qt_gui.QGuiApplication = gui.QGuiApplication
    qtpy = types.ModuleType("qtpy")
    _install(monkeypatch, "qtpy", qtpy)
    _install(monkeypatch, "qtpy.QtCore", qt_core)
    _install(monkeypatch, "qtpy.QtGui", qt_gui)

    window._set_desktop_identity()

    assert seen["prgname"] == window.WINDOW_CLASS
    assert seen["application_name"] == window.APP_NAME
    # WM_CLASS 的 instance (与 Wayland 的 app id) 就是桌面条目的 StartupWMClass。
    assert seen["application_name_qt"] == window.WINDOW_CLASS
    assert seen["desktop_file_name"] == window.WINDOW_CLASS


def test_window_identity_never_raises_without_a_backend(monkeypatch) -> None:
    """一个后端都没有是正常情况 (无界面运行的机器), 不该炸。"""
    for name in ("gi", "gi.repository", "qtpy", "qtpy.QtCore", "qtpy.QtGui",
                 "PyQt6", "PyQt6.QtCore", "PyQt6.QtGui"):
        monkeypatch.setitem(sys.modules, name, None)
    window._set_desktop_identity()


# ------------------------------------------------------------------ 关窗即退出

def _unconnected_session(monkeypatch) -> tuple[Session, list]:
    """未连接的会话 + 一个记录 `close()` 是否被调用的探针。

    探针**同时真的调用** `close()`: 收尾失败不该被测试掩盖掉。
    """
    session = Session(port_finder=lambda: None)
    closed: list = []
    real_close = session.close
    monkeypatch.setattr(session, "close",
                        lambda: (closed.append(True), real_close()))
    return session, closed


def test_the_window_entry_url_carries_a_build_token(tmp_path: Path) -> None:
    """入口 URL 键在入口文件的 mtime 上 —— 否则 WebKit 的持久缓存让窗口渲染上一版界面。

    见 `server._window_entry_url`: 窗口的 webview 存储是持久化的 (操作员的设置要留住),
    WebKit 顺手把整包前端也缓存了; 入口 URL 不变的话, 重建之后窗口仍发不出静态请求。
    """
    from litearm_studio_daemon.server import _window_entry_url

    ui = tmp_path / "dist"
    ui.mkdir()
    index = ui / "index.html"
    index.write_text("<!doctype html>")

    url = _window_entry_url("http://127.0.0.1:8765/", ui)
    assert url == f"http://127.0.0.1:8765/?v={index.stat().st_mtime_ns}"
    # 同一个文件 → 同一个 URL → 缓存照常命中 (别每次都当成新构建)。
    assert _window_entry_url("http://127.0.0.1:8765/", ui) == url


def test_the_window_entry_url_is_plain_without_an_entry(tmp_path: Path) -> None:
    """没有前端目录 (还没构建) 时原样返回, 不凭空多一个查询串。"""
    from litearm_studio_daemon.server import _window_entry_url

    assert _window_entry_url("http://127.0.0.1:8765/", None) == "http://127.0.0.1:8765/"
    empty = tmp_path / "dist"
    empty.mkdir()
    assert _window_entry_url("http://127.0.0.1:8765/", empty) == "http://127.0.0.1:8765/"


def test_serve_hands_the_window_a_cache_busted_url(monkeypatch, tmp_path: Path) -> None:
    """端到端: `serve` 交给窗口的 URL 带构建指纹 (走 `window_runner` 注入点)。"""
    ui = tmp_path / "dist"
    ui.mkdir()
    (ui / "index.html").write_text("<!doctype html>")
    session, _ = _unconnected_session(monkeypatch)
    seen: dict = {}

    def fake_window(url: str, *, on_ready) -> None:
        seen["url"] = url

    asyncio.run(serve(session, http_port=0, ui_dir=str(ui), window_runner=fake_window))
    assert "?v=" in seen["url"]


def test_closing_the_window_stops_the_server_and_tears_the_session_down(
        monkeypatch) -> None:
    """本文件的核心断言。

    真 uvicorn 起在真端口上; 假件只负责"窗口开着的时候服务在答话, 然后关掉"。
    """
    session, closed = _unconnected_session(monkeypatch)
    seen: dict = {}
    handle = _Handle()

    def fake_window(url: str, *, on_ready) -> None:
        # ---- 窗口"开着" ----
        with urllib.request.urlopen(url + "api/health", timeout=5) as resp:
            seen["health"] = json.loads(resp.read())
        seen["url"] = url
        on_ready(handle)
        request = urllib.request.Request(url + "api/focus", method="POST", data=b"")
        with urllib.request.urlopen(request, timeout=5) as resp:
            seen["focus"] = json.loads(resp.read())
        # ---- 操作员关掉了窗口: 函数返回 ----

    asyncio.run(serve(session, http_port=0, ui_dir="/nonexistent-ui",
                      window_runner=fake_window))

    assert seen["health"]["ok"] is True
    assert seen["url"].startswith("http://127.0.0.1:")
    # 第二次启动的落点: 窗口确实被抬起来了 (`/api/focus` 走通了整条链)。
    assert seen["focus"] == {"ok": True, "focused": True}
    assert handle.raised == 1
    # 收尾: 释放串口（不主动失能）。
    assert closed == [True]

    # 服务真的停了 —— 端口不再有人监听。
    port = seen["url"].split(":")[2].rstrip("/")
    with pytest.raises(OSError):
        urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=1)


def test_the_update_health_marker_waits_for_the_window_to_show(monkeypatch,
                                                              tmp_path) -> None:
    """新版本只有**真正显示了窗口**才算健康 —— 否则坏版本会躲过自动回滚。

    场景: 更新 helper 拉起新版本并等 `LITEARM_STUDIO_UPDATE_HEALTH_FILE`。新版本
    建好窗口对象、但 GUI 后端初始化失败时, 旧实现会在 `webview.start()` 之前就写
    健康标记; helper 于是保留一个打不开窗口的版本。健康标记必须等 backend 的
    `shown` 事件。
    """
    session, _ = _unconnected_session(monkeypatch)
    health = tmp_path / "healthy.json"
    monkeypatch.setenv("LITEARM_STUDIO_UPDATE_HEALTH_FILE", str(health))
    handle = _Handle()
    seen: dict = {}

    def fake_window(url: str, *, on_ready) -> None:
        on_ready(handle)
        # 窗口对象已经建好, 但 backend 还没显示它 —— 此时报健康就是过早。
        seen["before"] = health.exists()
        assert handle.shown_callbacks == [updates.mark_startup_healthy]
        handle.fire_shown()
        seen["after"] = health.exists()

    asyncio.run(serve(session, http_port=0, ui_dir="/nonexistent-ui",
                      window_runner=fake_window))

    assert seen == {"before": False, "after": True}
    assert json.loads(health.read_text(encoding="utf-8"))["pid"] == os.getpid()


def test_a_window_that_cannot_open_still_releases_the_hardware(monkeypatch) -> None:
    """后端起不来时, 收尾**照样**要发生。

    否则就是最坏的一种失败: 操作员看到一句错误, 而串口还被这个进程握着 —— 与改造前
    "关掉窗口进程还在跑"是同一个后果。
    """
    session, closed = _unconnected_session(monkeypatch)

    def boom(url: str, *, on_ready) -> None:
        raise window.WindowUnavailable("没有可用的 webview 后端")

    with pytest.raises(window.WindowUnavailable):
        asyncio.run(serve(session, http_port=0, ui_dir="/nonexistent-ui",
                          window_runner=boom))
    assert closed == [True]


def test_focus_reports_false_when_there_is_no_window() -> None:
    """无界面运行时 `/api/focus` 如实说没有窗口可抬, 而不是假装成功。"""
    from fastapi.testclient import TestClient

    session = Session(port_finder=lambda: None)
    app = create_app(session, version="9.9.9-test", repo_dist=None,
                     focus=None)
    response = TestClient(app).post("/api/focus")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "focused": False}


def test_focus_raises_the_window_when_there_is_one() -> None:
    from fastapi.testclient import TestClient

    session = Session(port_finder=lambda: None)
    handle = _Handle()
    app = create_app(session, version="9.9.9-test", repo_dist=None,
                     focus=lambda: (handle.raise_window(), True)[1])
    response = TestClient(app).post("/api/focus")
    assert response.json() == {"ok": True, "focused": True}
    assert handle.raised == 1


# ---------------------------------------------- 包内那套桌面栈的指针 (issue #123)

def test_a_frozen_directory_that_is_not_there_hands_the_stack_back(monkeypatch,
                                                                   tmp_path) -> None:
    """PyInstaller 点向包内桌面栈的变量, 在包内**没有**那个目录时要删掉。

    冻结产物里那些目录由 `packaging/hooks/hook-gi.py` 保证不存在 (桌面栈改由目标机提供),
    而 GLib 见到变量就不再找自己的编译期默认目录 —— 留着它, `gi.require_version
    ('WebKit2', '4.1')` 一个 typelib 都找不到, 窗口开不出来。删掉它才回到系统那一份。
    """
    missing = tmp_path / "gio_modules"  # 造一个指向不存在目录的值
    monkeypatch.setenv("GI_TYPELIB_PATH", str(missing))
    monkeypatch.setenv("GIO_MODULE_DIR", str(missing))

    window._use_the_system_stack()

    assert "GI_TYPELIB_PATH" not in os.environ
    assert "GIO_MODULE_DIR" not in os.environ


def test_gstreamer_bundle_paths_are_handed_back_to_the_system(monkeypatch,
                                                              tmp_path) -> None:
    """PyInstaller 的 GStreamer 变量指回包内时必须摘掉。

    `GST_PLUGIN_PATH=_MEIPASS` 会让 WebKit 的渲染子进程把 `_internal` 下的每个
    `.so`（包括 Python 扩展）当插件扫描；`GST_PLUGIN_SYSTEM_PATH=''` 又禁掉系统
    插件；`GST_REGISTRY` 指向包内的只读文件。三条都交回系统。
    """
    bundle = tmp_path / "_internal"
    bundle.mkdir()
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setenv(
        "GST_PLUGIN_PATH",
        f"{bundle}:{bundle / 'gst_plugins'}:/usr/lib/gstreamer-1.0")
    monkeypatch.setenv("GST_PLUGIN_SYSTEM_PATH", "")
    monkeypatch.setenv("GST_REGISTRY", str(bundle / "registry.bin"))

    window._use_the_system_gstreamer()

    assert os.environ["GST_PLUGIN_PATH"] == "/usr/lib/gstreamer-1.0"
    assert "GST_PLUGIN_SYSTEM_PATH" not in os.environ
    assert "GST_REGISTRY" not in os.environ


def test_gstreamer_system_paths_are_left_alone(monkeypatch, tmp_path) -> None:
    bundle = tmp_path / "_internal"
    bundle.mkdir()
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setenv("GST_PLUGIN_PATH", "/usr/lib/gstreamer-1.0")
    monkeypatch.setenv("GST_PLUGIN_SYSTEM_PATH", "/usr/lib/gstreamer-1.0")
    monkeypatch.setenv("GST_REGISTRY", "/home/user/.cache/gstreamer-1.0/registry.bin")

    window._use_the_system_gstreamer()

    assert os.environ["GST_PLUGIN_PATH"] == "/usr/lib/gstreamer-1.0"
    assert os.environ["GST_PLUGIN_SYSTEM_PATH"] == "/usr/lib/gstreamer-1.0"
    assert os.environ["GST_REGISTRY"].startswith("/home/user/")


def test_a_frozen_directory_that_exists_is_left_alone(monkeypatch, tmp_path) -> None:
    """目录真的在 (别的形态把桌面栈收进了包) 就别动它 —— 那条路本来就该走包里的。

    同一条规则也保护源码直接运行: 那时这两个变量根本没设, 什么都不该发生。
    """
    present = tmp_path / "gi_typelibs"
    present.mkdir()
    monkeypatch.setenv("GI_TYPELIB_PATH", str(present))

    window._use_the_system_stack()

    assert os.environ["GI_TYPELIB_PATH"] == str(present)


def test_focus_refuses_another_origin() -> None:
    """别的网页不该能把窗口抬到操作员脸上 (与 `/ws`、`/api/export` 同一套判据)。

    这是唯一一条有副作用却没有同源判据的路由: `fetch(..., {mode:"no-cors"})` 是简单请求,
    不发预检, 响应不透明但副作用照落 —— 而它抬起的是握着机械臂控制的那张窗口。
    """
    from fastapi.testclient import TestClient

    session = Session(port_finder=lambda: None)
    handle = _Handle()
    app = create_app(session, version="9.9.9-test", repo_dist=None,
                     focus=lambda: (handle.raise_window(), True)[1])

    response = TestClient(app).post("/api/focus",
                                    headers={"Origin": "http://evil.example"})

    assert response.status_code == 403
    assert response.json()["error"] == "cross-origin"
    assert handle.raised == 0


def test_focus_still_answers_the_second_process() -> None:
    """本机第二个实例的抬窗请求不带 `Origin` —— 那条路必须照常走通。

    带 Origin 才判: `instance.py` 用的是 urllib, 它不发这个头; 把"没有 Origin"读成
    跨源会让"图标被点了两次"变成一个突兀的 403。
    """
    from fastapi.testclient import TestClient

    session = Session(port_finder=lambda: None)
    handle = _Handle()
    app = create_app(session, version="9.9.9-test", repo_dist=None,
                     focus=lambda: (handle.raise_window(), True)[1])
    response = TestClient(app).post("/api/focus")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "focused": True}
    assert handle.raised == 1


def test_focus_accepts_an_origin_that_was_explicitly_allowed() -> None:
    """`--allow-origin` 放行过的开发期页面照常能抬窗 (与 `/api/export` 一致)。"""
    from fastapi.testclient import TestClient

    session = Session(port_finder=lambda: None)
    handle = _Handle()
    app = create_app(session, version="9.9.9-test", repo_dist=None,
                     focus=lambda: (handle.raise_window(), True)[1],
                     allow_origins=("http://localhost:5173",))
    response = TestClient(app).post(
        "/api/focus", headers={"Origin": "http://localhost:5173",
                               "Host": "127.0.0.1:8765"})
    assert response.status_code == 200
    assert handle.raised == 1


# ------------------------------------------------------------------ 渲染进程崩溃自愈

class _FakeScheduler:
    """GLib 定时器替身: 记下 (delay, callback), 测试手动触发或取消。"""

    def __init__(self) -> None:
        self.pending: dict[int, tuple[float, Any]] = {}
        self.scheduled: list[tuple[float, int]] = []
        self.cancelled: list[int] = []
        self._next = 1

    def schedule(self, delay: float, callback) -> int:
        handle = self._next
        self._next += 1
        self.pending[handle] = (delay, callback)
        self.scheduled.append((delay, handle))
        return handle

    def cancel(self, handle: int) -> None:
        self.cancelled.append(handle)
        self.pending.pop(handle, None)

    def delays(self) -> list[float]:
        return [delay for delay, _ in self.pending.values()]

    def fire(self, delay: float) -> None:
        matches = [h for h, (d, _) in self.pending.items() if d == delay]
        assert len(matches) == 1, f"expected one timer at {delay}s, pending: {self.pending}"
        _, callback = self.pending.pop(matches[0])
        callback()


class _FakeGtkWebView:
    """`WebKit2.WebView` 的最小替身: 记录连接了哪些信号, 可由测试触发。"""

    def __init__(self, *, uri: str = "", legacy_signals: bool = False) -> None:
        self.handlers: dict[str, list] = {}
        self.connected: list[str] = []
        self.page_id = 4321
        self.uri = uri
        self.legacy_signals = legacy_signals

    def connect(self, signal: str, handler) -> int:
        if self.legacy_signals and signal == "web-process-terminated":
            raise TypeError("unknown signal web-process-terminated")
        self.handlers.setdefault(signal, []).append(handler)
        self.connected.append(signal)
        return len(self.connected)

    def emit(self, signal: str, *args) -> None:
        for handler in list(self.handlers.get(signal, [])):
            handler(self, *args)

    def get_page_id(self) -> int:
        return self.page_id

    def get_uri(self) -> str:
        return self.uri


def _fake_gtk_backend(uid: str, webview_obj: Any) -> Any:
    """pywebview `webview.platforms.gtk` 的最小替身 (含 BrowserView.instances)。"""
    return types.SimpleNamespace(
        BrowserView=types.SimpleNamespace(
            instances={uid: types.SimpleNamespace(webview=webview_obj)}),
        webkit=types.SimpleNamespace(LoadEvent=types.SimpleNamespace(FINISHED=3)),
        webkit_ver=(2, 44, 0),
        renderer="gtkwebkit2",
    )


def _make_guard(**overrides):
    scheduler = _FakeScheduler()
    reloads: list[bool] = []
    pages: list[str] = []
    kwargs = dict(
        url="http://127.0.0.1:8765/?v=1",
        reload=lambda: reloads.append(True),
        show_recovery_page=lambda html: pages.append(html),
        schedule=scheduler.schedule,
        cancel=scheduler.cancel,
        max_restarts=3,
        restart_delays=(0.5, 2.0, 5.0),
        stable_after=60.0,
    )
    kwargs.update(overrides)
    guard = window.RendererCrashGuard(**kwargs)
    return guard, scheduler, reloads, pages


def test_a_renderer_crash_schedules_a_reload_and_logs_why(caplog) -> None:
    """进程终止 ⇒ 记下 reason/次数/page_id, 退避后重新加载界面一次。"""
    caplog.set_level(logging.DEBUG)
    guard, scheduler, reloads, pages = _make_guard()
    guard.set_page_id_provider(lambda: 4321)

    guard.on_web_process_terminated(0)

    assert guard.attempts == 1
    assert scheduler.delays() == [0.5]
    assert reloads == [] and pages == []          # 先等退避, 不在信号回调里同步加载
    assert any(
        record.name == "litearm_studio_daemon.window"
        and record.levelno == logging.WARNING
        and "crashed" in record.getMessage()
        and "1/3" in record.getMessage()
        and "4321" in record.getMessage()
        for record in caplog.records
    )
    obs_records = [getattr(r, "obs_record", None) for r in caplog.records]
    obs_records = [r for r in obs_records if r]
    assert any(
        r["event"] == schema.WINDOW_RENDERER_TERMINATED
        and r["fields"]["reason"] == "crashed"
        and r["fields"]["action"] == "reload_scheduled"
        and r["fields"]["page_id"] == 4321
        for r in obs_records
    )

    scheduler.fire(0.5)

    assert reloads == [True]
    assert guard.attempts == 1


def test_duplicate_termination_signals_do_not_queue_extra_reloads() -> None:
    """新旧信号 (或同一崩溃重复上报) 不能排两次重载 / 吃掉两次预算。"""
    guard, scheduler, reloads, _ = _make_guard()
    guard.on_web_process_terminated(0)
    guard.on_web_process_terminated(0)
    assert guard.attempts == 1
    assert len(scheduler.pending) == 1
    scheduler.fire(0.5)
    assert reloads == [True]


def test_repeated_renderer_crashes_are_bounded_and_show_a_recovery_page(caplog) -> None:
    """连续崩溃最多自动重载 3 次; 之后不再循环, 改显示可手动重试的提示页。"""
    guard, scheduler, reloads, pages = _make_guard()

    for index, delay in enumerate((0.5, 2.0, 5.0), start=1):
        guard.on_web_process_terminated(0)
        assert guard.attempts == index
        assert scheduler.delays() == [delay]
        scheduler.fire(delay)
    assert reloads == [True, True, True]
    assert pages == []

    guard.on_web_process_terminated(0)

    assert guard.attempts == 4
    assert scheduler.delays() == []               # 不再排自动重载
    assert reloads == [True, True, True]
    assert len(pages) == 1
    assert "http://127.0.0.1:8765/?v=1" in pages[0]
    assert "重新加载界面" in pages[0]
    assert any(
        record.name == "litearm_studio_daemon.window"
        and record.levelno == logging.ERROR
        and "反复终止" in record.getMessage()
        for record in caplog.records
    )

    # 放弃之后再来终止信号: 既不重载, 也不反复把恢复页再装一遍。
    guard.on_web_process_terminated(0)
    assert len(pages) == 1
    assert reloads == [True, True, True]
    assert scheduler.delays() == []


def test_api_termination_is_not_treated_as_a_crash() -> None:
    """`TERMINATED_BY_API` 是有人主动终止渲染进程, 不是崩溃, 不该触发自愈。"""
    guard, scheduler, reloads, pages = _make_guard()
    guard.on_web_process_terminated(2)
    assert guard.attempts == 0
    assert reloads == [] and pages == [] and not scheduler.pending


def test_a_stable_page_resets_the_crash_budget() -> None:
    """页面加载完成并稳定一段时间后清零计数 —— 偶发慢速崩溃仍能持续自愈。"""
    guard, scheduler, reloads, _ = _make_guard(max_restarts=1, restart_delays=(0.5,))
    guard.on_web_process_terminated(0)
    scheduler.fire(0.5)
    guard.on_load_finished("http://127.0.0.1:8765/?v=1")
    assert scheduler.delays() == [60.0]

    scheduler.fire(60.0)
    assert guard.attempts == 0

    guard.on_web_process_terminated(0)
    assert guard.attempts == 1
    assert scheduler.delays() == [0.5]


def test_a_crash_before_stability_cancels_the_reset_and_hits_the_limit() -> None:
    """稳定计时还没到就再次崩溃 ⇒ 计数累加; 到上限后不再自动重载。"""
    guard, scheduler, reloads, pages = _make_guard(max_restarts=1, restart_delays=(0.5,))
    guard.on_web_process_terminated(0)
    scheduler.fire(0.5)
    guard.on_load_finished("http://127.0.0.1:8765/?v=1")
    assert scheduler.delays() == [60.0]

    guard.on_web_process_terminated(0)

    assert 60.0 not in scheduler.delays()         # 稳定计时被取消
    assert guard.attempts == 2
    assert len(pages) == 1
    assert reloads == [True]


def test_manual_reload_from_the_recovery_page_resets_the_budget() -> None:
    """操作员从恢复页点链接 (或刷新) 成功加载界面 ⇒ 人工重试, 预算重新开始。"""
    guard, scheduler, reloads, pages = _make_guard(max_restarts=1, restart_delays=(0.5,))
    guard.on_web_process_terminated(0)
    scheduler.fire(0.5)
    guard.on_web_process_terminated(0)
    assert len(pages) == 1 and guard.attempts == 2

    guard.on_load_finished("http://127.0.0.1:8765/?v=1")

    assert guard.attempts == 0
    assert scheduler.delays() == [60.0]
    guard.on_web_process_terminated(0)
    assert guard.attempts == 1
    assert scheduler.delays() == [0.5]           # 稳定计时被新的崩溃取消
    assert reloads == [True]


def test_clean_close_is_not_confused_with_a_crash_and_cancels_pending_reloads() -> None:
    """正常关窗先标记 closing ⇒ 取消待重载的定时器, 后续终止信号一律忽略。"""
    guard, scheduler, reloads, pages = _make_guard()
    guard.on_web_process_terminated(0)
    assert len(scheduler.pending) == 1

    guard.mark_closing()

    assert guard.closing is True
    assert scheduler.pending == {}
    assert len(scheduler.cancelled) == 1
    guard.on_web_process_terminated(0)
    guard.on_load_finished("http://127.0.0.1:8765/?v=1")
    assert reloads == [] and pages == []
    assert scheduler.pending == {}


def test_gtk_signal_attachment_reloads_on_termination(monkeypatch, caplog) -> None:
    """`before_show` 时接到真实 WebKit 信号: 终止 → 重载 URL; 关窗事件停用自愈。"""
    caplog.set_level(logging.DEBUG)
    fake_window = _FakeWindow()
    fake_wv = _FakeGtkWebView(uri="http://127.0.0.1:8765/?v=1")
    backend = _fake_gtk_backend(fake_window.uid, fake_wv)
    monkeypatch.setattr(window, "_gtk_webview_backend", lambda: backend)
    scheduler = _FakeScheduler()
    url = "http://127.0.0.1:8765/?v=1"

    guard = window._arm_renderer_crash_guard(
        fake_window, url, schedule=scheduler.schedule, cancel=scheduler.cancel)
    assert guard is not None
    assert fake_window.events.before_show.handlers       # 之前还没挂上

    fake_window.events.before_show.fire()

    assert guard.attached is True
    assert "web-process-terminated" in fake_wv.connected
    assert "load-changed" in fake_wv.connected
    fake_wv.emit("web-process-terminated", 0)
    assert scheduler.delays() == [0.5]
    assert any("4321" in r.getMessage() for r in caplog.records
               if r.name == "litearm_studio_daemon.window")
    scheduler.fire(0.5)
    assert fake_window.loaded_urls == [url]

    fake_wv.emit("load-changed", 3)
    assert 60.0 in scheduler.delays()
    fake_window.events.closing.fire()
    assert guard.closing is True
    assert scheduler.pending == {}
    fake_wv.emit("web-process-terminated", 0)
    assert fake_window.loaded_urls == [url]


def test_older_webkit_without_a_termination_reason_still_recovers(monkeypatch) -> None:
    """没有 `web-process-terminated` 的旧 WebKitGTK 回退到 `web-process-crashed`。"""
    fake_window = _FakeWindow()
    fake_wv = _FakeGtkWebView(legacy_signals=True)
    backend = _fake_gtk_backend(fake_window.uid, fake_wv)
    monkeypatch.setattr(window, "_gtk_webview_backend", lambda: backend)
    scheduler = _FakeScheduler()
    url = "http://127.0.0.1:8765/?v=1"

    guard = window._arm_renderer_crash_guard(
        fake_window, url, schedule=scheduler.schedule, cancel=scheduler.cancel)
    assert guard is not None
    fake_window.events.before_show.fire()

    assert guard.attached is True
    assert "web-process-crashed" in fake_wv.connected
    assert "web-process-terminated" not in fake_wv.connected
    fake_wv.emit("web-process-crashed")
    scheduler.fire(0.5)
    assert fake_window.loaded_urls == [url]


def test_no_crash_handler_is_attached_when_gtk_backend_is_unavailable(monkeypatch) -> None:
    """缺少 gi/WebKit 或后端是 Qt 时: 挂载静默跳过, 绝不抛错 (软依赖)。"""
    fake_window = _FakeWindow()
    monkeypatch.setattr(window, "_gtk_webview_backend", lambda: None)
    scheduler = _FakeScheduler()

    guard = window._arm_renderer_crash_guard(
        fake_window, "http://127.0.0.1:8765/",
        schedule=scheduler.schedule, cancel=scheduler.cancel)
    assert guard is not None
    fake_window.events.before_show.fire()        # 不抛异常

    assert guard.attached is False
    assert fake_window.loaded_urls == []
    assert scheduler.pending == {}


def test_run_window_arms_the_renderer_watch_only_for_the_gtk_backend(monkeypatch) -> None:
    """窗口层只在 GTK 后端装崩溃监听; Qt/Windows 路径原样不动。"""
    fake = _FakeWebview()
    monkeypatch.setitem(sys.modules, "webview", fake)
    monkeypatch.setattr(window, "_will_use_gtk", lambda: False)

    window.run_window("http://127.0.0.1:8765/", on_ready=lambda handle: None)

    assert fake.window.events.before_show.handlers == []


def test_run_window_wires_crash_recovery_to_a_gtk_webview(monkeypatch) -> None:
    """整条接线: run_window → before_show → WebKit 信号 → 退避定时器 → load_url。"""
    fake = _FakeWebview()
    fake_wv = _FakeGtkWebView()
    backend = _fake_gtk_backend(fake.window.uid, fake_wv)
    scheduler = _FakeScheduler()
    monkeypatch.setitem(sys.modules, "webview", fake)
    monkeypatch.setattr(window, "_will_use_gtk", lambda: True)
    monkeypatch.setattr(window, "_gtk_webview_backend", lambda: backend)
    monkeypatch.setattr(window, "_glib_schedule", scheduler.schedule)
    monkeypatch.setattr(window, "_glib_cancel", scheduler.cancel)
    url = "http://127.0.0.1:8765/?v=1"

    window.run_window(url, on_ready=lambda handle: None)

    assert "web-process-terminated" in fake_wv.connected
    fake_wv.emit("web-process-terminated", 0)
    assert scheduler.delays() == [0.5]
    scheduler.fire(0.5)
    assert fake.window.loaded_urls == [url]
