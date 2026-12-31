"""把 daemon + SDK + 界面打成一个可执行程序（计划 Phase 5）。

用法（**仓库根目录**执行，且 `pnpm build` 已经产出 `dist/`）：

```bash
python packaging/build.py
# 产物：packaging/dist/litearm-studio-daemon[.exe]              （单文件，默认）

LITEARM_STUDIO_BUNDLE_MODE=onedir python packaging/build.py
# 产物：packaging/dist/litearm-studio-daemon/litearm-studio-daemon[.exe]
```

两种形态的取舍见 `bundle_mode()`：单文件每次启动都要把整包解到临时目录，目录不用。

三件事：

* **版本来源唯一**：优先环境变量 `LITEARM_STUDIO_VERSION`（CI 传 git tag），否则
  `git describe --tags`，再否则 `0.0.0+dev`。写进 `_build_version.py`（构建产物，
  不入库，见 `.gitignore`）—— 这样 `hello.daemon` 报的就是发出去的那个 tag，
  而不是 manifest 里的 `0.0.0+semantic-release` 占位符。
* **把界面打进包**：`dist/` 以 `--add-data` 放到 `_MEIPASS/dist`，
  `server.resolve_ui_dir()` 认识这个冻结路径（免手工 `--ui-dir`）。
* **把 SDK 打进包**：SDK 与轨迹工具库都不在 PyPI 上，来源**只有一个** —— 本仓的 git
  submodule（`sdk/`，tag 即版本），开发 venv / CI / `.deb` 容器 / Windows 构建都
  从它装（`make sdk`）。`litearm` 连同 `pyserial` 一起内嵌，`litearm_tool_trajectory`
  是 daemon 的示教轨迹引擎。
* **夹爪 SDK 按平台收**：`litegrip` 需要 `fcntl` / `PF_CAN`，Windows 上装了也
  import 不了 —— 那里的构建**不收它**，产物里夹爪是缺席的（D10）。Linux 上缺它
  则**直接判失败**：一个"忘了装 SDK"的 Linux 产物会静默地没有夹爪，而那是发布物
  必须具备的能力。
"""
from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

# ⚠ Windows 控制台默认是 cp1252: 打中文会抛 `UnicodeEncodeError`, 让**整个构建步骤**
# 判失败 —— 实测 CI 上 PyInstaller 已经成功, 却死在后一句 `print` 上。先切 UTF-8。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
    except Exception:  # noqa: BLE001 - 非标准流/老解释器就保持原样
        pass

ROOT = Path(__file__).resolve().parents[1]
DAEMON_SRC = ROOT / "daemon" / "src"
UI_DIST = ROOT / "dist"
OUT_DIST = ROOT / "packaging" / "dist"
WORK = ROOT / "packaging" / "build"
VERSION_FILE = DAEMON_SRC / "litearm_studio_daemon" / "_build_version.py"
#: 打包期注入的激活服务地址（可选）。与版本号同一个套路：构建时生成、不入库、
#: 用完删掉。见 `activation.default_activation_url()`。
ACTIVATION_URL_FILE = DAEMON_SRC / "litearm_studio_daemon" / "_build_activation_url.py"
#: 安装形态（`portable` / `deb`）。`.deb` 与便携版是同一个发布 job 里的两次构建，
#: 更新器必须知道自己在哪一种里 —— `.deb` 更新走包管理器，不能拿便携产物去替换。
DISTRIBUTION_FILE = DAEMON_SRC / "litearm_studio_daemon" / "_build_distribution.py"
#: 打包期注入的更新清单 base（可选）。默认由 daemon 内置 GitHub 地址；企业镜像 /
#: staging 用同一个环境变量指向别处，终端用户不必设置任何东西。
UPDATE_BASE_URL_FILE = DAEMON_SRC / "litearm_studio_daemon" / "_build_update_base_url.py"
#: 打包期注入的**验签公钥**（可选）。JSON 文档，形状见
#: `updates.parse_update_public_key`。注入后这个构建只接受带有效签名的清单；
#: 不注入 = 保持旧行为（只依赖 HTTPS + SHA-256）。
UPDATE_PUBKEY_FILE = DAEMON_SRC / "litearm_studio_daemon" / "_build_update_pubkey.py"
EXE_NAME = "litearm-studio-daemon"

#: 安装形态的允许取值。与 `updates.distribution()` 同一词表。
DISTRIBUTION_ENV = "LITEARM_STUDIO_DISTRIBUTION"
DISTRIBUTIONS = ("portable", "deb")

#: 更新清单 base 的环境变量名。与 `updates.default_base_url()` 同一口径。
UPDATE_BASE_URL_ENV = "LITEARM_STUDIO_UPDATE_BASE_URL"

#: 验签公钥的环境变量名。值是 `{"keyId": "...", "n": "<base64>", "e": 65537}`。
UPDATE_PUBKEY_ENV = "LITEARM_STUDIO_UPDATE_PUBKEY"

#: 窗口后端的选择。`gtk` 借系统的 WebKitGTK（产物小），`qt` 自带 Chromium（产物 ~250 MB）。
#: 没设就自动：有 GTK 用 GTK，否则 Qt。见 `window_backend()`。
WINDOW_BACKEND_ENV = "LITEARM_STUDIO_WINDOW_BACKEND"

#: 这个变量允许的取值。⚠ 同一个变量在 `deb.py` 里也有一份（那边据此决定包的 `Depends`），
#: 两份**都**是各自模块的单一事实来源 —— `test_deb.py` 直接比对这两个元组，而不是把值
#: 抄成字面量，这样只在一边新增一个取值会当场判失败（否则它会以 `.deb` 构建末尾一个
#: 未捕获的 `SystemExit` 的形态出现，而用例全绿）。
WINDOW_BACKENDS = ("gtk", "qt", "native")

#: GTK 后端要显式点名的 gi 模块 —— 窗口后端用到它们，而它们**全部**由目标机提供。
#: 点名只是把这层依赖写下来（`WebKit2` 尤其：它从来没有进过包）；收与不收由
#: `packaging/hooks/` 决定，见 `hooks_args()`。
GTK_MODULES = ("Gtk", "Gdk", "GdkPixbuf", "Gio", "GLib", "GObject", "Pango", "Atk")
# Windows 可执行文件的图标。不传 `--icon` 时 PyInstaller 会用它自带的默认图标 ——
# 发出去的程序在资源管理器/任务栏里就是那个通用图标，而不是我们的标识。
# Linux 的 ELF 不嵌图标，这个参数在 Linux 上只是被 PyInstaller 接受后忽略。
ICON = ROOT / "assets" / "litearm.ico"

#: 我们自己的 PyInstaller 钩子目录（见 `packaging/hooks/`）。它**替代**（不是补充）
#: PyInstaller 自带的同名钩子 —— PyInstaller 每个模块只留一条钩子，同名的用户钩子优先。
#: 里面的几条合起来做一件事：桌面栈（GTK/GLib/GIO 的库、typelib、加载器、模块）由目标机
#: 提供，产物里一份都不带，因此也不会盖住系统那份。见 `hooks_args()`。
HOOKS_DIR = ROOT / "packaging" / "hooks"


def resolve_version() -> str:
    """tag > git describe > 兜底。统一的去 `v` 前缀口径由调用方决定。"""
    env = os.environ.get("LITEARM_STUDIO_VERSION", "").strip()
    if env:
        return env
    try:
        described = subprocess.check_output(
            ["git", "describe", "--tags", "--always"], cwd=ROOT, text=True,
            stderr=subprocess.DEVNULL).strip()
        return described or "0.0.0+dev"
    except Exception:  # noqa: BLE001 - 没有 git 也能构建（只是版本不精确）
        return "0.0.0+dev"


def resolve_activation_url() -> str:
    """打包期注入的激活服务地址；没给就返回空串（用 daemon 里的内置生产地址）。

    ⚠ 与版本号不同，这个**不是必填**：正式包用内置默认即可。它存在是为了能用同一份
    源码出指向别的环境的包（staging / 本地联调），而**不**要求终端用户设环境变量。
    """
    url = os.environ.get("LITEARM_ACTIVATION_URL", "").strip()
    if not url:
        return ""
    # 形态闸门放在这里：写进包的地址要是坏串，打包照样成功，用户端只会看到"连不上
    # 激活服务" —— 而那正是这个功能要消灭的那种失败。
    if not url.startswith(("http://", "https://")):
        raise SystemExit(f"LITEARM_ACTIVATION_URL 必须是 http(s) 地址，实得 {url!r}")
    return url


def activation_build_args(url: str) -> list[str]:
    """注入地址时，显式让 PyInstaller 收下那个模块。

    ⚠ `activation.py` 那句 import 在**函数体内**（惰性，好让源码直接运行时不必有这个
    文件）。PyInstaller 的静态分析通常能找到函数内 import，但那取决于它有没有把该模块
    扫进依赖图。显式 hidden-import 是"地址不许静默丢掉"的兜底 —— 丢掉的话打包照样
    成功，而发出去的包仍然连内置的生产地址。
    """
    if not url:
        return []
    return ["--hidden-import", "litearm_studio_daemon._build_activation_url"]


def resolve_distribution() -> str:
    """`LITEARM_STUDIO_DISTRIBUTION` > `portable`。只认 `portable` / `deb`。

    `.deb` 构建必须显式说自己是 deb：更新器据此在清单里选择 `-deb` 条目（旧格式是
    `latest-<platform>-deb.json`）和包管理器安装路径。写错一个值要**当场失败**，不能静默按 portable 走 —— 那会
    让一个 dpkg 拥有的安装被当成"可以自己替换文件"。
    """
    value = os.environ.get(DISTRIBUTION_ENV, "").strip().lower()
    if not value:
        return "portable"
    if value not in DISTRIBUTIONS:
        raise SystemExit(
            f"{DISTRIBUTION_ENV} 只接受 {' / '.join(DISTRIBUTIONS)}，实得 {value!r}")
    return value


def resolve_update_base_url() -> str:
    """`LITEARM_STUDIO_UPDATE_BASE_URL`；没给就返回空串（用 daemon 内置的 GitHub 地址）。

    ⚠ 与激活地址不同，这个**不是必填**：正式包用内置地址即可。它存在是为了能用同一份
    源码出指向镜像 / staging 的包，而**不**要求终端用户设环境变量。
    """
    url = os.environ.get(UPDATE_BASE_URL_ENV, "").strip()
    if not url:
        return ""
    if not url.startswith(("http://", "https://")):
        raise SystemExit(f"{UPDATE_BASE_URL_ENV} 必须是 http(s) 地址，实得 {url!r}")
    # 统一成带尾斜杠的 base；更新器按 `<base>/latest.json` 拼（旧 release 回退到
    # `<base>/latest-<platform>.json`）。
    return url.rstrip("/") + "/"


def resolve_update_public_key() -> str:
    """`LITEARM_STUDIO_UPDATE_PUBKEY`；没给就返回空串（这个构建不要求清单签名）。

    ⚠ 这里做一次形状校验，而不是把坏 JSON 写进产物：构建成功、发布后才发现所有
    客户端都验不过签，是最贵的一种失败。
    """
    raw = os.environ.get(UPDATE_PUBKEY_ENV, "").strip()
    if not raw:
        return ""
    try:
        import base64
        import json
        doc = json.loads(raw)
    except ValueError:
        raise SystemExit(f"{UPDATE_PUBKEY_ENV} 不是合法的 JSON") from None
    if not isinstance(doc, dict):
        raise SystemExit(f"{UPDATE_PUBKEY_ENV} 必须是 JSON 对象")
    key_id = doc.get("keyId")
    encoded = doc.get("n")
    exponent = doc.get("e")
    if not isinstance(key_id, str) or not key_id.strip():
        raise SystemExit(f"{UPDATE_PUBKEY_ENV} 缺少 keyId")
    try:
        modulus = int.from_bytes(base64.b64decode(encoded, validate=True), "big")
    except (ValueError, TypeError):
        raise SystemExit(f"{UPDATE_PUBKEY_ENV} 的 n 不是合法的 base64") from None
    if isinstance(exponent, bool) or not isinstance(exponent, int) or exponent < 3:
        raise SystemExit(f"{UPDATE_PUBKEY_ENV} 的 e 不合法")
    if modulus.bit_length() < 2048:
        raise SystemExit(f"{UPDATE_PUBKEY_ENV} 的公钥短于 2048 位")
    # 规范成一行，避免把环境变量里的换行/空白带进生成的模块。
    return json.dumps(doc, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def update_build_args(update_base_url: str, public_key: str = "") -> list[str]:
    """更新器构建期模块的 PyInstaller 参数。

    `_build_distribution` **总是**有（每次构建都写），所以总是显式收；base URL 与
    验签公钥只在注入时才有对应模块。这些 import 都在函数体内，静态分析不保证跟得到。
    """
    args = ["--hidden-import", "litearm_studio_daemon._build_distribution"]
    if update_base_url:
        args += ["--hidden-import", "litearm_studio_daemon._build_update_base_url"]
    if public_key:
        args += ["--hidden-import", "litearm_studio_daemon._build_update_pubkey"]
    return args


#: 夹爪 SDK 的平台判据。与 daemon 侧的 `__main__.build_gripper_session` 同一条口径：
#: Linux 上提供，别处缺席。这里用 `sys.platform` 而不是 `os.name`，因为判据是
#: PF_CAN（POSIX 内核特性）而不是"是不是 Windows"。
GRIPPER_PLATFORMS = ("linux",)


def sdk_available(name: str) -> bool:
    """这个包在当前解释器里装了吗（不 import 它 —— import 会执行模块代码）。"""
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):  # pragma: no cover - 名字被别的包挡住
        return False


def arm_build_args() -> list[str]:
    """机械臂 SDK（`litearm` 与它带来的 `pyserial`）的 PyInstaller 参数。

    ⚠ 缺了要**判失败**，理由与下面那三条一样，只是后果更早发生：`litearm` 是靠
    submodule 装进来的（不在 PyPI 上），一个没装它的构建照样"成功" —— PyInstaller
    把解析不到的 `import litearm` 当 WARNING 放行，于是产物能启动、一连臂就
    ModuleNotFoundError。那是发布物里最不该有的一种缺陷：只有插上真机才暴露。
    """
    missing = [n for n in ("litearm", "serial") if not sdk_available(n)]
    if missing:
        raise SystemExit(
            f"找不到 SDK {', '.join(missing)} —— 发布出来的产物**连不上机械臂**。"
            "它随本仓的 submodule 一起来（`sdk/litearm-python`）：\n"
            "    make sdk        # 或 git submodule update --init --recursive")
    print("[package] 收集机械臂 SDK litearm（含 pyserial；不含可选的 URDF/网格）")
    # v1.4.0 起 litearm 随包附带约 61 MB 的 URDF/STL，供其可选的本地运动学与
    # 自碰撞入口使用；Studio 只走固件侧的 IK/运动命令，不碰这两个入口，收进来
    # 只会让每次发布（.deb 与便携包）平白多背约 20 MB 压缩体积。
    # `--collect-submodules` 保证所有 Python 子模块进包，但跳过 package data。
    # 若 Studio 以后要用 `arm.kinematics` / `CollisionModel`，改回 `--collect-all`
    # 并确认 litearm 的 assets 一并进入产物。
    return ["--collect-submodules", "litearm", "--collect-all", "serial"]


def trajectory_tool_build_args() -> list[str]:
    """轨迹工具库 (`litearm_tool_trajectory`) 的 PyInstaller 参数。

    它是 daemon 的示教轨迹引擎（录制/回放/模型），随本仓 submodule
    (`sdk/litearm-tool-trajectory`) 安装, 同样不在 PyPI 上。缺了要判失败:
    PyInstaller 会把解析不到的 import 当 WARNING 放行, 产物一连到轨迹面板就
    报 ModuleNotFoundError。
    """
    if not sdk_available("litearm_tool_trajectory"):
        raise SystemExit(
            "找不到轨迹工具库 `litearm_tool_trajectory` —— 发布出来的产物无法"
            "录制/回放示教轨迹。它随本仓的 submodule 一起来"
            "（`sdk/litearm-tool-trajectory`）：\n"
            "    make sdk        # 或 git submodule update --init --recursive")
    print("[package] 收集轨迹工具库 litearm_tool_trajectory")
    return ["--collect-submodules", "litearm_tool_trajectory"]


def zeroing_build_args() -> list[str]:
    """标零库 (`litearm_auto_zero`) 的 PyInstaller 参数。

    它是关节标零的引擎（MIT 撞挡 → 写零 → 校验），随本仓 submodule
    (`sdk/litearm-auto-zero`) 安装，不在 PyPI 上。缺了要判失败：PyInstaller
    会把解析不到的 import 当 WARNING 放行，产物一打开标零页就报
    ModuleNotFoundError。
    """
    if not sdk_available("litearm_auto_zero"):
        raise SystemExit(
            "找不到标零库 `litearm_auto_zero` —— 发布出来的产物无法做关节标零。"
            "它随本仓的 submodule 一起来（`sdk/litearm-auto-zero`）：\n"
            "    make sdk        # 或 git submodule update --init --recursive")
    print("[package] 收集标零库 litearm_auto_zero")
    return ["--collect-submodules", "litearm_auto_zero"]


def handeye_build_args() -> list[str]:
    """手眼标定库 (`handeye_studio`) 的 PyInstaller 参数。

    它是离线标定流程的引擎 (检测/求解/导出), 随本仓 submodule
    (`sdk/litearm-hand-eye-calibration`) 安装, 同样不在 PyPI 上。缺了要判失败:
    PyInstaller 会把解析不到的 import 当 WARNING 放行, 产物一打开标定页就报
    ModuleNotFoundError。

    只收 `core` 与包数据 (内置示例): 桌面 Qt 界面 (`handeye_studio.ui`) 与
    matplotlib / PyQt5 不进入产物 —— 那套界面与 studio 无关。
    """
    if not sdk_available("handeye_studio"):
        raise SystemExit(
            "找不到手眼标定库 `handeye_studio` —— 发布出来的产物无法做离线标定。"
            "它随本仓的 submodule 一起来"
            "（`sdk/litearm-hand-eye-calibration`）：\n"
            "    make sdk        # 或 git submodule update --init --recursive")
    print("[package] 收集手眼标定库 handeye_studio")
    return [
        "--collect-submodules", "handeye_studio.core",
        "--collect-data", "handeye_studio",
        "--exclude-module", "handeye_studio.ui",
        "--exclude-module", "PyQt5",
        "--exclude-module", "matplotlib",
    ]


def camera_build_args() -> list[str]:
    """相机 SDK (`pyrealsense2` / `pyorbbecsdk`): 读取出厂内参的探测子进程要用。"""
    missing = [name for name in ("pyrealsense2", "pyorbbecsdk") if not sdk_available(name)]
    if missing:
        raise SystemExit(
            f"找不到相机 SDK {', '.join(missing)} —— 发布出来的产物无法从相机 SDK 读取内参。\n"
            "    pip install -e 'daemon[camera]'\n"
            "    pip install --no-deps pyorbbecsdk2==2.1.2")
    print("[package] 收集相机 SDK pyrealsense2 / pyorbbecsdk")
    return [
        "--collect-all", "pyrealsense2",
        "--hidden-import", "pyrealsense2",
        "--hidden-import", "pyorbbecsdk",
        "--hidden-import", "pyorbbecsdk.pyorbbecsdk",
    ]


def gripper_build_args() -> list[str]:
    """夹爪 SDK 的 PyInstaller 参数, 或一句"为什么没有它"。

    `--collect-all litegrip` 是必须的：包里除了 .py 还有三份 JSON（两个模板与出厂
    标定）和 `py.typed`，只收模块的话 `load_template()` 找不到文件会抛。
    """
    on_gripper_platform = sys.platform.startswith(GRIPPER_PLATFORMS)
    if not on_gripper_platform:
        print(f"[package] {sys.platform}: 夹爪缺席 (需要 PF_CAN), 不收 litegrip")
        return []
    if not sdk_available("litegrip"):
        raise SystemExit(
            "找不到夹爪 SDK `litegrip`，但这是 Linux 构建 —— 发布出来的 Linux 产物"
            "会**没有夹爪**。它随本仓的 submodule 一起来（`sdk/litegrip-python`，"
            "版本由 .gitmodules 钉住）：\n"
            "    make sdk        # 或 git submodule update --init --recursive")
    print("[package] 收集夹爪 SDK litegrip（含模板与出厂标定）")
    return ["--collect-all", "litegrip"]


def dfu_build_args() -> list[str]:
    """固件升级（USB DFU）引擎的 PyInstaller 参数。

    两个包都**必须显式收**，PyInstaller 的静态分析看不见它们：

    * `usb`（pyusb）—— 它是**动态加载** libusb 的（`ctypes`），没有 import 语句；
    * `libusb_package` —— 它不只是 .py，还带着各平台的 libusb 动态库。少了它，
      冻结出来的 exe 在 Windows 上会"静默地没有后端"：`usb.core.find()` 恒为空，
      GUI 报"未发现设备"而板子其实就在 DFU 模式。这正是上游 `dfu-flash` 踩过的坑。

    ⚠ 缺 pyusb 时**判失败**，与夹爪那条同一条口径：谁都可以在没有它的情况下把包装
    出去，而发出去的产物里"固件升级"永远显示"引擎不可用" —— 一个静默残缺的能力
    比一个构建失败难查得多。
    """
    if not sdk_available("usb"):
        raise SystemExit(
            "找不到固件烧录引擎 `pyusb`，发布出来的产物**没有固件升级能力**。\n"
            "    pip install pyusb libusb-package")
    args = ["--collect-all", "usb"]
    if sdk_available("libusb_package"):
        print("[package] 收集 libusb（libusb-package 自带各平台动态库）")
        args += ["--collect-all", "libusb_package"]
    else:
        # 不判失败：Linux 上系统 libusb 通常够用（engine 会回退到 pyusb 自带查找）。
        # 但 Windows 上少了它多半就是"找不到设备"，所以说清楚。
        print("[package] ⚠ 没有 libusb-package —— Windows 上可能需要手工放 "
              "libusb-1.0.dll，或装 ST 的 WinUSB 驱动")
    return args


def vr_build_args() -> list[str]:
    """VR 通道（zenoh）的 PyInstaller 参数。

    `zenoh` 是**原生扩展**（Rust 编出来的模块 + 一坨 .so/.dll），PyInstaller 的静态
    分析看不见它内部的东西 —— 必须 `--collect-all`，否则冻结产物里 `import zenoh`
    直接失败，而失败的样子是"VR 页面永远显示桥不在线"。

    缺 zenoh 时判失败：没有它，产物里的 VR 通道永远是缺席的，而"缺席"在界面上
    与"桥没开"长得一模一样 —— 一个静默残缺的能力比一次构建失败难查得多。
    """
    if not sdk_available("zenoh"):
        raise SystemExit(
            "找不到 zenoh（eclipse-zenoh），发布出来的产物**没有 VR 通道**。\n"
            "    pip install eclipse-zenoh")
    print("[package] 收集 zenoh（VR 通道：订桥的快照、发动作）")
    return ["--collect-all", "zenoh"]
def teleop_build_args() -> list[str]:
    """同构遥操 vendored 参考实现与 SDK 副本的 PyInstaller 参数 (issue #294)。

    worker 子进程由同一份可执行文件以 ``--teleop-worker`` 启动, 而它运行时把
    ``ref/_vendor/litearm`` 与 ``teleop/litegrip`` 作为**源码目录**放上 sys.path
    (参考实现的 provenance 落点检查按真实文件路径判断) —— 所以除了子模块, 还要把这些
    目录作为 data 原样带进产物。
    """
    pkg = ROOT / "daemon" / "src" / "litearm_studio_daemon" / "teleop"
    return [
        "--collect-submodules", "litearm_studio_daemon.teleop",
        "--collect-data", "litearm_studio_daemon.teleop.litegrip",
        "--add-data", f"{pkg / 'ref' / '_vendor' / 'litearm'}{os.pathsep}"
                      f"litearm_studio_daemon/teleop/ref/_vendor/litearm",
        "--add-data", f"{pkg / 'litegrip'}{os.pathsep}"
                      f"litearm_studio_daemon/teleop/litegrip",
        "--hidden-import", "litearm_studio_daemon.teleop.worker",
    ]


def uvicorn_build_args() -> list[str]:
    """uvicorn 里那几个**运行时才选**的实现 —— 点名要的，不做整包收。

    ⚠ `--collect-submodules uvicorn` 是**冗余**的，而且正是它把最大的那件死重拖进来的：
    `pyinstaller-hooks-contrib` 的 `hook-uvicorn.py` 无条件执行
    `collect_submodules('uvicorn')`，于是 `uvicorn.loops.uvloop` 进包、它顶上那句
    `import uvloop` 又把 16 MB 的 uvloop 拉进来。所以删掉那个参数一点用都没有，
    真正起作用的是下面 `slimming_args()` 里的 `--exclude-module uvloop`。

    留下的是按**字符串**被引用的模块（`uvicorn/config.py` 的 `loop_factory`、
    `http_protocol`、`ws_protocol`、`lifespan` 字段与 `LOGGING_CONFIG`），
    静态分析看不见它们。
    """
    return [
        "--hidden-import", "uvicorn.logging",
        "--hidden-import", "uvicorn.loops.auto",
        "--hidden-import", "uvicorn.protocols.http.auto",
        "--hidden-import", "uvicorn.protocols.websockets.auto",
        "--hidden-import", "uvicorn.lifespan.on",
        # WebSocket 的实际实现（`protocols/websockets/auto.py` 的那个分支）。界面的
        # 状态推送全靠这条路 —— 今天它已经被 uvicorn 那个钩子顺带收进来了，显式写出来
        # 是为了钩子哪天变了也不会静默地少掉 WS。
        "--hidden-import", "uvicorn.protocols.websockets.websockets_sansio_impl",
    ]


def slimming_args() -> list[str]:
    """**明确不收**的包。每一条都是实测出来的死重，理由写在各自那一行上。

    实测（本机 14 核；`LITEARM_STUDIO_WINDOW_BACKEND=native` 的 onefile，两个版本同一台
    机器、同一份 `dist/`。GTK 变体同样含 uvloop，这四处差值按比例同样成立）：

    | | 修前 | 修后 |
    | --- | --- | --- |
    | 可执行文件 | 28.4 MB | 21.8 MB（-23%） |
    | 每次启动解包 | 68.9 MB / 349 项 | 48.0 MB / 337 项（-30%） |
    | 解包 + 导入（`--help`，中位，14 次） | 749 ms | 626 ms（-17%） |
    | 进程起到 `/api/health` 通（中位，6 次） | 1114 ms | 935 ms（-16%） |

    两组样本的分布不重叠（修后最慢的 697 ms 仍快于修前的中位）；`--help` 那一行只含
    解包与导入，去掉了服务启动的抖动，所以它是最干净的一条对照。

    ⚠ 这里**不动** httptools（解包 1.1 MB）：它同样是"可选实现"，但它是一个真实的运行时
    能力（更快的 HTTP 解析），为省 1.1 MB 换成纯 Python 的 h11 是笔不划算的买卖。
    `--exclude-module` 只去掉真正用不到的东西，不是把可选依赖一律砍掉。
    """
    return [
        # 解包 16.0 MB（占整包 23%），**单项最大**。`uvicorn.loops.auto` 只在
        # `import uvloop` 成功时才用它；本程序的事件循环要伺候一条 50Hz 状态推送、
        # 一个应用窗口和几十个静态资源请求，全在本机回环上 —— uvloop 带来的吞吐在这里
        # 没有可测量的收益，代价却是每次启动都要把这 16 MB 解包到临时目录。
        # 排掉之后 `auto` 退回 asyncio（实测：`asyncio.unix_events._UnixSelectorEventLoop`）。
        "--exclude-module", "uvloop",
        # 解包 1.2 MB，只有 `--reload`（开发期热重载）才 import 它 —— 冻结产物从不 reload。
        "--exclude-module", "watchfiles",
        # 解包 2.5 MB。依赖图里没有任何第三方包 import 它（`click/decorators.py` 提到
        # `pkg_resources` 只是一句注释），进包的是 PyInstaller 给 `pkg_resources` 准备的
        # 运行时钩子连带收进来的 setuptools 全家。
        "--exclude-module", "setuptools",
        "--exclude-module", "pkg_resources",
        # ⚠ `yaml` 不在这张表里：调参页的预设导入/导出与 HYY `DeviceConfig.yaml` 导入在
        # `litearm_studio_daemon.tuning` 里 module-level `import yaml`，排掉后冻结产物
        # 起不来（`launcher` → `__main__` → `session` → `tuning` 在启动路径上）。
    ]


def hooks_args() -> list[str]:
    """挂上我们自己的 PyInstaller 钩子目录（`packaging/hooks/`）。

    ⚠ 这一条**决定产物里有没有一份会盖住系统的桌面栈**，是修 Ubuntu 24.04 打不开窗口
    （issue #123）的那一半地方。PyInstaller 自带的六十多条 `hook-gi.repository.*` 会把
    **构建机**的 GTK/GDK/GLib/GIO 共享库、typelib、gdk-pixbuf 加载器、GIO 模块收进产物；
    它们带着与系统同名的 soname，在进程里盖住目标机的 —— 22.04 的 `libglib-2.0.so.0`
    盖住 24.04 的，24.04 的 `libgudev`（系统 WebKitGTK 要）于是找不到
    `g_once_init_enter_pointer`，WebKitGTK 加载失败，窗口开不出来。

    `--additional-hooks-dir` 里的目录被放在最前面，而一个模块只有一条钩子生效（优先级
    高的胜出），所以这个目录里的同名钩子是**替代**上游那些而不是给它们打补丁：我们把它们
    的汇合点堵上，让产物里一份桌面栈都不留，改由目标机提供（`docs/INSTALL.md` § 3.4）。
    完整理由见 `packaging/hooks/hook-gi.py`。

    少了这个参数不会有任何报错 —— 包只是白白多带一份（还要在 24.04 上坏掉）。
    所以 `test_build.py` 里有一条钉住它。
    """
    return ["--additional-hooks-dir", str(HOOKS_DIR)]


def window_build_args() -> list[str]:
    """应用窗口（`daemon/.../window.py`）的 PyInstaller 参数。

    `pywebview` 是**软依赖**（`daemon[ui]` extra）：无界面运行、CI 与测试都不装它。所以
    这里分两种情况，判据与夹爪 / pyusb 那两条同源：

    * 装了就收进来 —— 冻结产物必须能开窗，否则"关掉窗口就是退出"这条行为在发布版上
      根本不成立；
    * 没装就**判失败**，而不是打出一个没窗口的产物。一个能启动、能连臂、一开窗就退出码 3
      的 `.deb` 比一次构建失败难查得多。

    **两个后端，体积差一个数量级**（Linux）：

    * `gtk`：整个桌面栈都借系统的（WebKitGTK 那 94 MB、GTK/GLib 的库与 typelib 都在
      目标机上，由 `.deb` 的 `Depends` 提供，见 `deb.control_text`）。产物里只有 Python
      侧与 PyGObject。
    * `qt`：把 Qt WebEngine（一整个 Chromium）打进产物，不依赖任何系统库，代价是 `~250 MB`。

    选哪个由 `LITEARM_STUDIO_WINDOW_BACKEND` 决定，没设就自动：有 GTK 用 GTK，否则 Qt。
    """
    if not sdk_available("webview"):
        raise SystemExit(
            "找不到应用窗口的依赖 `pywebview`，发布出来的产物**打不开窗口** —— "
            "\"关掉窗口就是退出\"这条行为也就无从谈起。请装界面依赖：\n"
            '    pip install -e "daemon[ui]"')
    backend = window_backend()
    print(f"[package] 窗口后端 = {backend}")
    if backend == "gtk":
        return _gtk_build_args()
    if backend == "qt":
        return _qt_build_args()
    if backend == "native":
        return _native_build_args()
    raise SystemExit(
        "没有任何可用的窗口后端。二选一：\n"
        "    借系统的 GTK:  apt install python3-gi gir1.2-webkit2-4.1   （产物小）\n"
        '    自带的 Qt:     pip install -e "daemon[ui-qt]"             （产物 ~250 MB）')


def window_backend() -> str | None:
    """`gtk` / `qt` / `native`；一个都没有时返回 `None`。

    ⚠ Linux 上 `auto` 优先 GTK 是因为体积，不是因为 GTK 更好用：`libwebkit2gtk` 有
    94 MB，自带的 Qt 有 250 MB，而两者都要在系统里放一份 WebKit/Chromium 才能渲染。
    Windows 与 macOS 没有这个取舍 —— 它们**自带**内核（WebView2 / WKWebView），
    pywebview 直接用，既不用 GTK 也不用 Qt，所以那两个平台是 `native`。
    """
    forced = os.environ.get(WINDOW_BACKEND_ENV, "").strip().lower()
    if forced:
        if forced not in WINDOW_BACKENDS:
            raise SystemExit(
                f"{WINDOW_BACKEND_ENV} 只接受 {' / '.join(WINDOW_BACKENDS)}，实得 {forced!r}")
        return forced
    if not sys.platform.startswith("linux"):
        return "native"
    if gtk_available():
        return "gtk"
    if any(sdk_available(name) for name in ("PyQt6", "PySide6")):
        return "qt"
    return None


def gtk_available() -> bool:
    """这台构建机上有没有可用的 GTK + WebKit2 4.1（`gi` 是系统包，pip 装不了）。"""
    try:
        import gi  # noqa: PLC0415 - 只有构建 GTK 产物时才需要
        gi.require_version("WebKit2", "4.1")
    except Exception:  # noqa: BLE001 - 缺 gi、缺 typelib、版本不对都算"没有"
        return False
    return True


def _gtk_build_args() -> list[str]:
    """GTK 后端的参数。

    ⚠ **整个桌面栈都由目标机提供，产物里一份都不带**：`--hidden-import gi.repository.*`
    点的这几个模块只是把"窗口后端用到它们"写下来，它们的 typelib 与共享库来自系统，
    这里挂的 `packaging/hooks/` 保证 PyInstaller 不会把构建机那份收进来
    （见 `hooks_args()` 与 `packaging/hooks/hook-gi.py`）。

    这套依赖由 `.deb` 的 `Depends: gir1.2-webkit2-4.1` 一次要齐（→ `gir1.2-gtk-3.0` →
    `libgtk-3-0`、`libglib2.0-0`、`adwaita-icon-theme`、`glib-networking`…）；
    漏掉这条依赖的表现就是装完打开报"没有可用的 webview 后端"。

    便携产物没有包管理器替它要依赖，所以同一套东西要用户自己装 —— `docs/INSTALL.md` § 3.4
    把这件事写清楚了。
    """
    if not gtk_available():
        # ⚠ 被 `LITEARM_STUDIO_WINDOW_BACKEND=gtk` 强制指定、但机器上其实没有 GTK 时，
        # 静默继续会打出一个**开不了窗口**的产物 —— 正是这个函数要拦的那类失败。
        raise SystemExit(
            "选定了 GTK 窗口后端，但这台构建机上没有可用的 PyGObject / WebKit2 4.1。\n"
            "    apt install python3-gi gir1.2-webkit2-4.1\n"
            f"    或者去掉 {WINDOW_BACKEND_ENV}=gtk，改用自带的 Qt 后端")
    args = ["--collect-all", "webview", "--collect-all", "gi"]
    for name in GTK_MODULES:
        args += ["--hidden-import", f"gi.repository.{name}"]
    args += ["--hidden-import", "gi.repository.WebKit2"]
    return args


def _native_build_args() -> list[str]:
    """Windows / macOS 的窗口参数：系统自带内核，什么都不用额外收。

    pywebview 在那两个平台用 WebView2 / WKWebView，pywebview 自己的平台模块由
    `--collect-all webview` 收干净。Windows 上还要 Python.NET（pywebview 的依赖会带进来），
    它的加载器是动态导入的，静态分析看不见。
    """
    args = ["--collect-all", "webview"]
    if sys.platform == "win32":
        for name in ("pythonnet", "clr_loader"):
            if sdk_available(name):
                args += ["--collect-all", name]
    return args


def _qt_build_args() -> list[str]:
    """Qt 后端的参数。

    ⚠ `qtpy` 是**独立包**，不在 pywebview 的基础依赖里（只有它的 `[qt]` extra 才带）。
    所以"装了 PyQt6"并不等于 Qt 后端能起来 —— 它第一行就是 `from qtpy import ...`。
    少了它的表现是产物**构建成功**、一启动就报"没有可用的 webview 后端"。

    ⚠ **为什么显式列 QtWebEngine**：pywebview 经 `qtpy` 选绑定（运行时的动态选择），
    PyInstaller 的静态分析跟不到那条路；`qtpy` 自己也是运行时挑 PyQt/PySide 的。
    """
    if not sdk_available("qtpy"):
        raise SystemExit(
            "找不到 `qtpy` —— pywebview 的 Qt 后端要靠它选绑定，没有它产物开不了窗口。\n"
            '    pip install -e "daemon[ui-qt]"')
    args = [
        "--collect-all", "webview",
        # qtpy 是运行时选绑定的，静态分析看不见它到底会用哪一个。
        "--collect-all", "qtpy",
    ]
    for binding in ("PyQt6", "PySide6"):
        if sdk_available(binding):
            print(f"[package] Qt 绑定 = {binding}")
            hidden = ["QtWebEngineWidgets", "QtWebEngineCore", "QtWebChannel",
                      "QtNetwork", "QtCore", "QtGui", "QtWidgets"]
            for name in hidden:
                args += ["--hidden-import", f"{binding}.{name}"]
            return args
    raise SystemExit(
        "装了 `pywebview` 但没有任何 Qt 绑定，冻结出来的窗口会在选后端时失败。\n"
        '    pip install -e "daemon[ui-qt]"   # 它会拉 PyQt6')
    return args


#: 交付形态。两者是同一份代码的两种摆放方式，差别只在**启动时要不要解包**：
#:
#: * `onefile`（默认）—— 一个可执行文件，每次启动把整包解到临时目录再跑。
#: * `onedir` —— 一个目录，直接跑，没有解包这一步。
MODE_ENV = "LITEARM_STUDIO_BUNDLE_MODE"
BUNDLE_MODES = ("onefile", "onedir")


def bundle_mode() -> str:
    """`onefile` / `onedir`；没设就是 `onefile`。

    ⚠ 默认保持 `onefile` 是**有意的**：便携下载（其他 Linux、Windows）拿到的仍然是一个
    文件 —— 优化不该顺手改变用户拿到的东西。要用目录形态的交付（`.deb`）显式指定，
    见 `packaging/deb_build.sh`。

    实测（本机 14 核，`native` 变体，`--help` 只含解包与导入）：

    | | onedir | onefile |
    | --- | --- | --- |
    | 启动解包 | 无 | 48.0 MB / 337 项，每次启动都是 |
    | 解包 + 导入（`--help`，中位） | 578–700 ms | 850–1059 ms |
    | 起到 `/api/health` 通（中位） | 734 ms | 1060 ms |

    差约 **272–359 ms（-32%）**。绝对值随机器负载漂，所以两轮都是两种形态**交替**
    测量的：差值在两轮里都成立，而单看某一轮的绝对值会被别的进程带偏。

    所以目录形态是"装到系统里"该用的形态，而单文件是"下载一个文件就能跑"该用的形态 ——
    两者服务的是不同的场景，不是一个比另一个好。
    """
    forced = os.environ.get(MODE_ENV, "").strip().lower()
    if not forced:
        return "onefile"
    if forced not in BUNDLE_MODES:
        raise SystemExit(f"{MODE_ENV} 只接受 {' / '.join(BUNDLE_MODES)}，实得 {forced!r}")
    return forced


def bundle_mode_args(mode: str) -> list[str]:
    """交给 PyInstaller 的那一个开关。"""
    return ["--onedir"] if mode == "onedir" else ["--onefile"]


def bundle_output(mode: str) -> Path:
    """这个形态的产物路径 —— `onedir` 时是目录里那个可执行文件。"""
    name = EXE_NAME + (".exe" if os.name == "nt" else "")
    return OUT_DIST / name if mode == "onefile" else OUT_DIST / EXE_NAME / name


def bundle_size_mb(mode: str) -> float:
    """产物体积。`onedir` 要把整个目录加起来 —— 只量那个可执行文件会少报一个数量级。"""
    if mode == "onefile":
        return bundle_output(mode).stat().st_size / 1e6
    root = OUT_DIST / EXE_NAME
    return sum(p.stat().st_size for p in root.rglob("*") if p.is_file()) / 1e6


def console_build_args() -> list[str]:
    """Windows 上按 **GUI 子系统**打包 —— 双击不再弹出一个控制台窗口。

    ⚠ PyInstaller 默认打的是**控制台子系统**的可执行文件: 双击时 Windows 先给它分配
    一个控制台, 再运行我们的代码。对命令行工具那是对的, 对本程序不是 —— 它是个 GUI
    程序 (窗口由 `window.run_window` 自己创建, 关掉窗口就是退出), 而那个控制台从双击
    那一刻起就一直挂在任务栏上, 头一秒多还是全黑的。

    **实测** (Windows 11, 0.23.8 的发布产物, onefile, `--fake`):

    | 时刻 | 发生了什么 |
    | --- | --- |
    | 0.25 s | 控制台黑窗出现 (Windows 分配的) |
    | 0.25–1.72 s | 单文件引导器往 `%TEMP%\\_MEI*` 解包 —— **还没有 Python 代码在跑, 所以一个字都打不出来** |
    | 1.72 s | 第一行输出 |
    | 1.75 s | uvicorn 开始监听 |
    | 4.45 s | 应用窗口出现 (2.7 s 花在 WebView2 的初始化上) |

    也就是说"黑着没输出"的那几秒是解包, 与这个开关无关; 这个开关消掉的是那个窗口本身。

    ⚠ **代价说清楚**: `--windowed` 之后 `sys.stdout` / `sys.stderr` 是 `None`, 所有
    `print` 与 stderr 日志处理器都变成静默无操作 —— 于是"起不来的原因"也会一起消失。
    所以这一条**必须**与 `daemon/src/litearm_studio_daemon/fatal.py` 那三条一起上, 而且
    第二条不是可选的:

    * `ensure_streams()` —— 给 `None` 补一个 `os.devnull` 落点。**少了它程序根本起不来**:
      uvicorn 的 `DefaultFormatter.__init__` 无条件读 `sys.stdout.isatty()`, 抛在
      `serve()` 里配日志的时候 (实测 `AttributeError: 'NoneType' object has no attribute
      'isatty'`)。`--windowed` 只换"少一个控制台窗口"的前提是这一条在。
    * `show_fatal()` —— 没有可用的控制台时, 失败走对话框而不是写进 `nul`。
    * `attach_parent_console()` —— 从终端启动时把两个流接回那个终端。

    权威历史不受影响: 那是 `obs` 写的 JSONL 文件, 与这两个流无关。

    Linux 不加这个开关: 那边没有"控制台子系统"这回事, 从文件管理器启动本来就不开终端,
    而从终端启动时操作员正是**要**那份输出。
    """
    return ["--windowed"] if sys.platform == "win32" else []


def _stack_rules() -> Any:
    """`packaging/hooks/litearm_stack.py` —— "哪些名字算桌面栈"的唯一定义。

    ⚠ 与钩子共用同一份名单是有意的：这里的检查是那个"不收"承诺的**验收**，抄一份就等于
    让两边有机会说不同的话。理由写在那个文件里。
    """
    spec = importlib.util.spec_from_file_location(
        "litearm_stack", HOOKS_DIR / "litearm_stack.py")
    if spec is None or spec.loader is None:  # pragma: no cover - 只有文件没了才会
        raise SystemExit(f"读不到 {HOOKS_DIR / 'litearm_stack.py'}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def bundle_members(binary: Path, mode: str) -> list[str]:
    """产物里所有成员名（相对路径），两种形态都列得出来。

    * `onedir`：走那棵目录树。PyInstaller 把可执行文件以外的东西放在 `_internal/` 下，
      这里去掉那个前缀，好让两条路给出同一套名字。
    * `onefile`：读可执行文件里的归档目录。单文件形态在磁盘上没有第二个落点 ——
      "解包一次再看"意味着把一个刚打出来的产物真的跑起来。
    """
    if mode == "onedir":
        root = binary.parent
        names = []
        for path in sorted(root.rglob("*")):
            if not path.is_file():
                continue
            name = path.relative_to(root).as_posix()
            if name.startswith("_internal/"):
                name = name[len("_internal/"):]
            names.append(name)
        return names

    from PyInstaller.archive.readers import CArchiveReader  # noqa: PLC0415 - 只有单文件形态要

    return list(CArchiveReader(str(binary)).toc)


def desktop_stack_members(binary: Path, mode: str) -> list[tuple[str, str]]:
    """产物里混进来的桌面栈成员：`(名字, 为什么算)`，干净时是空表。

    ⚠ 这一条挡的是**没有任何报错**的那种退化：PyInstaller 换个版本、多出一条我们没堵的
    收集路径，构建照样"成功"，包却悄悄多带一份。它带着与目标机同名的 soname，于是又在
    某个没验过的发行版上盖住系统的 —— issue #123 就是这么出去的。单测拦不住这种（单测
    查的是我们自己的钩子，不是真实产物），只有查产物才拦得住。
    """
    rules = _stack_rules()
    found: list[tuple[str, str]] = []
    for name in bundle_members(binary, mode):
        why = rules.strikes(name)
        if why:
            found.append((name, why))
    return found


def main() -> int:
    if not (UI_DIST / "index.html").is_file():
        raise SystemExit(
            f"界面未构建: {UI_DIST}/index.html 不存在 —— 先执行 `pnpm build` "
            f"(打包必须带上界面, 否则可执行程序只能提供 /api/health)")
    if not (ROOT / "daemon" / "src" / "litearm_studio_daemon").is_dir():
        raise SystemExit(f"找不到 daemon 源码: {DAEMON_SRC}")
    # ⚠ 图标缺失要**在这里**失败，不能交给 PyInstaller：它接受不存在的 `--icon`
    # 路径然后照常打包成功（回到默认图标），于是"图标没换"这种问题只有用户能看到。
    if not ICON.is_file():
        raise SystemExit(
            f"找不到图标: {ICON} —— 它是入库文件；若被误删，用 "
            f"`node scripts/render-icon-png.mjs && node scripts/make-icon.mjs` 重新生成")

    version = resolve_version().lstrip("v")
    # ⚠ 先判参数形态, 再写任何构建产物: 坏参数要在**落地文件之前**就失败, 否则源码树里
    #   会留下一个只属于这次失败构建的 `_build_*` 文件 (下一条注释解释了它为什么要命)。
    activation_url = resolve_activation_url()
    distribution = resolve_distribution()
    update_base_url = resolve_update_base_url()
    update_public_key = resolve_update_public_key()
    mode = bundle_mode()
    # 窗口后端在这里读一次, 供产物检查判断"这次产物该不该带桌面栈" —— 参数由
    # `window_build_args()` 那边再读一遍 (同一个纯函数, 值一样)。
    backend = window_backend()
    print(f"[package] version = {version}")
    print(f"[package] 交付形态 = {mode}")
    print(f"[package] 安装形态 = {distribution}")
    print(f"[package] update base url = "
          f"{update_base_url or '内置 GitHub 地址 (未注入)'}")
    print(f"[package] update manifest signatures = "
          f"{'required (公钥已注入)' if update_public_key else 'not required (未注入公钥)'}")

    VERSION_FILE.write_text(
        '"""构建时生成 —— 不要提交（见 .gitignore）。"""\n'
        f'__version__ = "{version}"\n',
        encoding="utf-8")

    # 安装形态每次构建都必须有: 更新器据此决定走 dpkg 还是自替换。
    DISTRIBUTION_FILE.write_text(
        '"""构建时生成 —— 不要提交（见 .gitignore）。"""\n'
        f'__distribution__ = "{distribution}"\n',
        encoding="utf-8")

    if activation_url:
        ACTIVATION_URL_FILE.write_text(
            '"""构建时生成 —— 不要提交（见 .gitignore）。"""\n'
            f'__activation_url__ = "{activation_url}"\n',
            encoding="utf-8")
        print(f"[package] activation url = {activation_url}")
    else:
        print("[package] activation url = 内置生产地址 (未注入)")

    if update_base_url:
        UPDATE_BASE_URL_FILE.write_text(
            '"""构建时生成 —— 不要提交（见 .gitignore）。"""\n'
            f'__update_base_url__ = "{update_base_url}"\n',
            encoding="utf-8")
        print(f"[package] update base url = {update_base_url}")

    if update_public_key:
        UPDATE_PUBKEY_FILE.write_text(
            '"""构建时生成 —— 不要提交（见 .gitignore）。"""\n'
            f'__update_pubkey__ = {update_public_key!r}\n',
            encoding="utf-8")
        print(f"[package] update public key = {update_public_key}")

    shutil.rmtree(WORK, ignore_errors=True)
    OUT_DIST.mkdir(parents=True, exist_ok=True)

    # ⚠ 两个构建产物**必须**在 finally 里删。留在源码树里的后果不是"多一个文件"：
    #   下次源码直接运行会读到上一次打包注入的版本号 / 激活地址，于是"没打包却按打包
    #   的行为跑"—— 而这两处正是最不该被上一次构建污染的地方。
    try:
        args = [
            sys.executable, "-m", "PyInstaller",
            "--noconfirm", "--clean", *bundle_mode_args(mode),
            # GUI 子系统 (Windows): 双击只出应用窗口, 不出控制台
            *console_build_args(),
            "--name", EXE_NAME,
            # 可执行文件图标（Windows）；Linux 上被接受但忽略
            "--icon", str(ICON),
            "--paths", str(DAEMON_SRC),
            # 界面: _MEIPASS/dist （与 resolve_ui_dir 的冻结分支一致）
            "--add-data", f"{UI_DIST}{os.pathsep}dist",
            # 夹爪默认标定（calibration.packaged_factory_path）：它是 .json, 不写 import,
            # PyInstaller 静态分析看不见。少了它, 冻结产物在**没有设 LITEGRIP_FACTORY_CALIB**
            # 时会静默退回 litegrip 自带的那份（数字随 SDK 版本变), 而不是控制台自己钉的那份。
            "--collect-data", "litearm_studio_daemon",
            # SDK 不在 PyPI 上, 连数据文件一起收进来（缺了判失败, 见 arm_build_args）
            *arm_build_args(),
            *trajectory_tool_build_args(),
            *zeroing_build_args(),
            *handeye_build_args(),
            *camera_build_args(),
            *gripper_build_args(),
            *teleop_build_args(),
            *dfu_build_args(),
            *vr_build_args(),
            *window_build_args(),
            *activation_build_args(activation_url),
            *update_build_args(update_base_url, update_public_key),
            *uvicorn_build_args(),
            *slimming_args(),
            *hooks_args(),
            "--distpath", str(OUT_DIST),
            "--workpath", str(WORK),
            "--specpath", str(WORK),
            str(ROOT / "packaging" / "launcher.py"),
        ]
        print("[package] " + " ".join(args))
        subprocess.run(args, check=True, cwd=ROOT)

        produced = bundle_output(mode)
        if not produced.is_file():
            raise SystemExit(f"打包结束但没找到产物: {produced}")

        # ⚠ 只在 GTK 后端查: 桌面栈只可能从 `gi` 那条链进来 (Windows/macOS 用系统自带内核,
        #   Qt 自带 Chromium), 别的后端连这些名字都不会出现, 查它只是徒增误报的机会。
        if backend == "gtk":
            offenders = desktop_stack_members(produced, mode)
            if offenders:
                listing = "\n".join(f"    {name} —— {why}" for name, why in offenders[:20])
                raise SystemExit(
                    f"产物里混进了桌面栈的一份副本, 共 {len(offenders)} 项:\n{listing}\n"
                    "它带着与目标机同名的 soname, 会盖住系统那一份 —— Ubuntu 24.04 上窗口\n"
                    "打不开就是这么来的 (issue #123), 26.04 上则是旧 libstdc++/libgcc_s\n"
                    "缺 CXXABI_1.3.15 / GCC_13.0.0。两条出路: 打包参数/钩子没拦住\n"
                    "(看 packaging/hooks/hook-gi.py), 或者漏了一类东西, 把那一类加进\n"
                    "packaging/hooks/litearm_stack.py 的名单里。")
            print("[package] 产物检查: 没有桌面栈的库/typelib/加载器/数据")
        print(f"[package] 产物: {produced} ({bundle_size_mb(mode):.1f} MB)")
    finally:
        VERSION_FILE.unlink(missing_ok=True)
        ACTIVATION_URL_FILE.unlink(missing_ok=True)
        DISTRIBUTION_FILE.unlink(missing_ok=True)
        UPDATE_BASE_URL_FILE.unlink(missing_ok=True)
        UPDATE_PUBKEY_FILE.unlink(missing_ok=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
