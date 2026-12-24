"""VR 桥的生命周期 —— 上位机启动时拉起, 退出时收尾 (issue #11, #21)。

谁读这个文件: 改启动路径的人, 以及回答"为什么关掉窗口桥也跟着停了"的人。

**为什么由守护进程管, 而不是只改 deb 的启动脚本。** 同一个程序有四种起法 ——
源码 `python -m`, `pip install -e` 后的 entry point, `.deb` 的 PyInstaller 产物,
Windows 单文件 —— 只有前一种看得见仓库里的 shell 脚本。把这件事放在 Python 里,
四种形态走同一条路径, 单元测试也只替一层。

**边界。** 本模块只拉起/停止**已经装好的**桥, 不安装它、不猜机型、不改它的配置:
配置面是桥下发的 (`config.schema`), 页面按它渲染 (见前端 `VrConfigDialog`)。
桥起不来时如实说"桥不在线"; 本次进程照常按普通模式连机械臂 (不把串口让出去),
页面照旧可用 —— VR 通道本来就会自己重连。

**不抢串口。** VR 遥操时机械臂那条 USB CDC 归桥的 follow 服务独占。本模块对外
交出 :data:`NO_SUCH_PORT`, 由启动路径在**桥确实可用**且本进程没被显式指定
`--port` 时使用 —— 与旧文档里那种"启动器传 `--port /dev/ttyDOES_NOT_EXIST`"是
同一件事, 只是移进了 Python, 不再依赖某一种启动器。桥没装/起不来时不交串口:
那时让出去只会得到一个"控制台和 VR 都不能用"的进程。

**只停自己拉起的 (issue #21)。** 启动前已经在跑的桥不归我们管 (可能是 systemd 开机
自启、也可能是现场手工起的), 退出时也不去停它。但"本程序拉起过"这件事要能跨进程
边界活下来: 上一次会话被强杀/崩溃时留下的桥, 下一次会话必须认得出来、并在退出时
收掉, 否则它永远占着头显端口与机械臂串口。所以拉起桥时写一份**归属标记**
(:data:`OWNER_FILE_TEMPLATE`，按端口分文件，放在 `$XDG_STATE_HOME` 一类的状态目录里):

* 先记**写标记的 daemon** 的 PID + 进程指纹：owner 还活着时只复用、不接管，
  避免第二个 studio 把别人正在使用的桥当成残留停掉；
* 命令式: 再记桥进程的 PID + 进程启动时间 (macOS / Windows 各有自己的取法),
  下次先核对 PID 对应的还是不是那个进程, 再接管;
* systemd: 记 InvocationID + MainPID, 下次用 `systemctl show` 对拍 —— 单元被替换
  或重起过就不是我们的。

标记对不上就当成别人的桥 (启动前自启/手工起的), 不接管、也不停。`--keep-bridge` /
`LITEARM_KEEP_BRIDGE=1` 时本程序拉起的桥也留下, 标记**保留**, 下次会话仍认得它。

**端口不等于归属。** 原来只看"8765 有没有人答"就宣布就绪: 一个手工起的桥占着端口时,
`Restart=always` 的单元会一直因 `EADDRINUSE` 崩溃重启, 而本程序却报 ready, 退出时
还去 stop 那个已经死掉的单元。现在 systemd 路径用单元自己的 `MainPID` 核对端口归谁;
端口被单元之外的进程占着时, 报 :attr:`BridgeStatus.state` 的 ``port_occupied``,
而不是把崩溃循环说成就绪。
"""
from __future__ import annotations

import json
import logging
import os
import shlex
import signal
import socket
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set

from . import obs

log = logging.getLogger(__name__)

__all__ = [
    "BridgeManager",
    "BridgeStatus",
    "CMD_ENV",
    "KEEP_ENV",
    "NO_SUCH_PORT",
    "OWNER_FILE_TEMPLATE",
    "STATE_DIR_ENV",
    "UNIT",
    "keep_requested",
]

#: 让 daemon 不去连机械臂串口: VR 遥操时那条串口由桥的 follow 服务独占。
#: 名字本身就说明用意 —— 它不存在, 于是自动发现与打开都会如实失败, 不会碰任何真设备。
NO_SUCH_PORT = "/dev/ttyDOES_NOT_EXIST"

#: 桥的 systemd 用户级单元名。两种装法 (源码检出 / 一体包) 都叫这个名字, 所以它是
#: 稳定的契约; 单元指向哪份代码与配置不归这里管。
UNIT = "litearm-vr-bridge"

#: 显式指定启动命令 (排障 / 非 systemd 环境 / 单元被别的名字占用时)。给了它就不再
#: 走 systemd —— 显式的选择不做退让。
CMD_ENV = "LITEARM_VR_BRIDGE_CMD"

#: 退出时保留桥 (头显脱离界面继续遥操)。
KEEP_ENV = "LITEARM_KEEP_BRIDGE"

#: 归属标记所在的目录 (默认按平台惯例, 与日志目录同一套状态目录). 测试与"状态放
#: 别处"的操作员用得到 —— 与 `LITEARM_STUDIO_LOG_DIR` 同一条思路.
STATE_DIR_ENV = "LITEARM_STUDIO_STATE_DIR"

#: 归属标记文件名. 内容只记"哪一份桥是本程序拉起的", 不记任何设备或用户数据.
OWNER_FILE_NAME = "bridge-owner.json"  # v1 单文件；v2 起按端口分文件
OWNER_FILE_TEMPLATE = "bridge-owner-{port}.json"

#: 标记格式版本; 读到不认识的版本就当没有 (旧版程序写的标记不能拿来杀进程).
_OWNER_VERSION = 2

#: 桥默认在听的 WebSocket 端口 (头显那条边)。命令式启动没有 systemd 可以问,
#: 只能看端口。**不把 zenoh 的 7447 算进来**: 同机的 `litearm-server` 默认也听它,
#: 拿它当判据会把别的服务当成桥, 于是本程序以为"桥已在线"而不去拉。
#:
#: 这个默认值只是兜底: `BridgeManager(port=...)` (来自 `--bridge-port`) 优先,
#: 其次是桥自己也读的环境变量 `BRIDGE_PORT`。自定义端口时三处必须一致。
DEFAULT_READY_PORT = 8765

#: `systemctl` 这类短查询 (show / is-active) 的等待上限。用户系统总线没起来时会
#: 立刻报错, 这里只是兜底。
_SYSTEMCTL_TIMEOUT_S = 6.0

#: systemd 单元自己写了 `TimeoutStopSec=30`，收尾还要每臂 1.5s latch + 每受管进程
#: 最多 5s；6s 明显不够。命令式启动停进程走的是**同一份收尾逻辑**，所以两处共用
#: 这个预算，别再各写一个 45 让它们迟早漂开。
_SHUTDOWN_BUDGET_S = 45.0
_SYSTEMCTL_ACTION_TIMEOUT_S = _SHUTDOWN_BUDGET_S

#: 拉起桥之后等 WebSocket 端口就绪的上限。桥是常驻进程, 冷启动通常 1s 内。
READY_TIMEOUT_S = 15.0

#: 停命令式进程时等它收尾的上限。桥的 `close()` 与 systemd 那条路是同一份收尾逻辑:
#: 每臂 1.5s latch + 每个受管进程最多 5s, 而受管进程各自在独立 session 里 —— 主进程
#: 被强杀之后兜底杀不到它们。10s 不够走完, 给到与 `TimeoutStopSec=30` 同一个量级的
#: 45s; 真到超时才 SIGKILL 主进程。
STOP_TIMEOUT_S = _SHUTDOWN_BUDGET_S

#: systemd 认为单元"还在跑"的 ActiveState. `activating` 也算: 开机自启/有人正在
#: start 时它已经在起来的路上, 此时再去 start 一次只会把重启计数重置.
_RUNNING_UNIT_STATES = frozenset({"active", "activating", "reloading"})


@dataclass(frozen=True)
class BridgeStatus:
    """一次启动的结局 —— 经 `vr_conn` 交给页面, 让"桥不在线"能说出下一步。

    `state` 是稳定的机器可读名 (页面按它选文案与命令):

    * ``not_installed``: 本机既没有 unit, 也没给 `--bridge-cmd`;
    * ``reused``: 启动前已经在跑, 本次不接管;
    * ``adopted``: 上一次会话拉起、这次仍在跑的桥, 本次接管 (退出时收掉);
    * ``ready``: 本次拉起并就绪;
    * ``start_failed``: systemd/Popen 启动失败;
    * ``ready_timeout``: 拉起了, 但在 `READY_TIMEOUT_S` 内端口未就绪, 已收掉;
    * ``port_occupied``: 端口被单元/标记之外的进程占着 —— 桥可能可用, 但不是本次
      拉起的, 退出时也不会去停它 (issue #21);
    * ``not_managed`` / ``remote`` / ``console_owns_serial`` / ``fake`` /
      ``vr_disabled``: 本次启动没有桥管理器, 由 `__main__` 按启动形状填。
    """

    state: str
    mode: str = ""
    port: Optional[int] = None
    command: Optional[str] = None
    endpoint: Optional[str] = None

    def as_dict(self) -> dict:
        """JSON 安全的形状 (`None` 字段保留, 页面按 `state` 取用)。"""
        return asdict(self)


def _resolve_port(port: Optional[int]) -> int:
    """显式参数 > 环境变量 `BRIDGE_PORT` > 默认 8765。"""
    if port is not None:
        return int(port)
    raw = (os.environ.get("BRIDGE_PORT") or "").strip()
    if raw:
        try:
            return int(raw)
        except ValueError:
            pass
    return DEFAULT_READY_PORT


def keep_requested(value: Optional[str] = None) -> bool:
    """`LITEARM_KEEP_BRIDGE=1/true/yes/on` 视为真。空值 / 未设 = 退出时停桥。"""
    text = (os.environ.get(KEEP_ENV, "") if value is None else value).strip().lower()
    return text in ("1", "true", "yes", "on")


def _port_open(port: int, host: str = "127.0.0.1", timeout: float = 0.25) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _int_or_0(value: Any) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return 0


def _default_state_dir() -> Path:
    """归属标记放在哪 —— 跟日志目录同一套平台惯例 (Linux 是 XDG 状态目录).

    ⚠ 与 `obs.handlers.default_log_dir` 分开写而不是复用它: 那个函数在 Windows 上
    会多带一层 `Logs` (日志的位置), 而标记不是日志。这里只写读路径, 不创建目录。
    """
    override = (os.environ.get(STATE_DIR_ENV) or "").strip()
    if override:
        return Path(override).expanduser()
    home = Path.home()
    if sys.platform == "darwin":
        return home / "Library" / "Application Support" / "litearm-studio"
    if os.name == "nt":
        base = (os.environ.get("LOCALAPPDATA") or "").strip()
        root = Path(base).expanduser() if base else home / "AppData" / "Local"
        return root / "litearm-studio"
    base = (os.environ.get("XDG_STATE_HOME") or "").strip()
    root = Path(base).expanduser() if base else home / ".local" / "state"
    return root / "litearm-studio"


def _linux_boot_id() -> Optional[str]:
    try:
        return Path("/proc/sys/kernel/random/boot_id").read_text(encoding="utf-8").strip()
    except OSError:
        return None


def _process_identity(pid: int) -> Optional[str]:
    """PID 对应的"同一个进程"的指纹; 读不到返回 None.

    PID 会被复用, 所以只记 PID 不够。Linux 用 `/proc/<pid>/stat` 的 starttime
    (本次开机后的时钟滴答数) 加上 boot_id —— 跨重启后 boot_id 就不同, 旧标记自然
    失效。macOS 用 `ps -o lstart=`; Windows 用进程创建时间。僵尸进程返回 None。
    """
    if pid <= 0:
        return None
    if sys.platform.startswith("linux"):
        try:
            stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        except OSError:
            return None
        # comm (字段 2) 里可以有空格和括号, 所以从**最后一个** ')' 之后再切。
        try:
            rest = stat.rsplit(")", 1)[1].split()
        except IndexError:
            return None
        if not rest or rest[0] == "Z":
            return None
        # ')' 之后第一个 token 是字段 3 (state), starttime 是字段 22 ⇒ 下标 19。
        if len(rest) <= 19:
            return None
        return f"linux:{_linux_boot_id() or '-'}:{rest[19]}"
    if sys.platform == "darwin":
        try:
            completed = subprocess.run(
                ["ps", "-o", "lstart=", "-p", str(pid)],
                capture_output=True, text=True, timeout=_SYSTEMCTL_TIMEOUT_S)
        except (OSError, subprocess.SubprocessError):
            return None
        text = (completed.stdout or "").strip()
        return f"ps:{text}" if completed.returncode == 0 and text else None
    if os.name == "nt":
        try:
            completed = subprocess.run(
                ["powershell", "-NoProfile", "-Command",
                 f"(Get-Process -Id {int(pid)} -ErrorAction Stop)"
                 ".StartTime.ToUniversalTime().ToString('o')"],
                capture_output=True, text=True, timeout=_SYSTEMCTL_TIMEOUT_S)
        except (OSError, subprocess.SubprocessError):
            return None
        text = (completed.stdout or "").strip()
        return f"win:{text}" if completed.returncode == 0 and text else None
    return None


def _linux_process_state(pid: int) -> Optional[str]:
    """Linux `/proc/<pid>/stat` 的进程状态字符 (R/S/D/Z/...); 读不到返回 None."""
    try:
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
    except OSError:
        return None
    try:
        rest = stat.rsplit(")", 1)[1].split()
    except IndexError:
        return None
    return rest[0] if rest else None


def _pid_alive(pid: int) -> Optional[bool]:
    """进程还在不在; 判断不了返回 None (Windows 上按进程是否还列在 tasklist 里)."""
    if pid <= 0:
        return False
    if os.name == "posix":
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        except OSError:
            return None
        if sys.platform.startswith("linux") and _linux_process_state(pid) == "Z":
            # 僵尸已经退出、只剩一个 PID 槽；对归属判断而言就是死了。
            return False
        return True
    try:
        completed = subprocess.run(
            ["tasklist", "/FI", f"PID eq {int(pid)}", "/NH"],
            capture_output=True, text=True, timeout=_SYSTEMCTL_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError):
        return None
    return str(int(pid)) in (completed.stdout or "")


def _listening_socket_inodes(port: int) -> Optional[Set[str]]:
    """Linux: 监听 `port` 的 socket inode 集合; 读不到 /proc 返回 None."""
    inodes: Set[str] = set()
    found = False
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            text = Path(path).read_text(encoding="utf-8")
        except OSError:
            continue
        found = True
        for line in text.splitlines()[1:]:
            fields = line.split()
            if len(fields) < 10 or fields[3] != "0A":  # 0A = LISTEN
                continue
            try:
                local_port = int(fields[1].rsplit(":", 1)[1], 16)
            except (IndexError, ValueError):
                continue
            if local_port == port:
                inodes.add(fields[9])
    return inodes if found else None


def _pid_listens_on(pid: int, port: int) -> Optional[bool]:
    """`pid` 是不是那个监听 `port` 的进程; 无法判断返回 None.

    Linux 走 /proc: 先从 /proc/net/tcp{,6} 找出监听该端口的 socket inode, 再看
    pid 的 fd 里有没有它。macOS 用 lsof, Windows 用 netstat -ano 的 PID 列。
    这个判据只在 systemd 路径上用 —— "端口有人答"不等于"单元在答"。
    """
    if pid <= 0:
        return False
    if sys.platform.startswith("linux"):
        inodes = _listening_socket_inodes(port)
        if inodes is None:
            return None
        if not inodes:
            return False
        try:
            fds = list(Path(f"/proc/{pid}/fd").iterdir())
        except OSError:
            return None
        for entry in fds:
            try:
                target = os.readlink(entry)
            except OSError:
                continue
            if target.startswith("socket:[") and target[8:-1] in inodes:
                return True
        return False
    if sys.platform == "darwin":
        try:
            completed = subprocess.run(
                ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
                capture_output=True, text=True, timeout=_SYSTEMCTL_TIMEOUT_S)
        except (OSError, subprocess.SubprocessError):
            return None
        if completed.returncode == 0:
            pids = {line.strip() for line in (completed.stdout or "").splitlines()}
            return str(pid) in pids
        return False if completed.returncode == 1 else None
    if os.name == "nt":
        try:
            completed = subprocess.run(
                ["netstat", "-ano", "-p", "TCP"],
                capture_output=True, text=True, timeout=_SYSTEMCTL_TIMEOUT_S)
        except (OSError, subprocess.SubprocessError):
            return None
        if completed.returncode != 0:
            return None
        suffix = f":{port}"
        for line in (completed.stdout or "").splitlines():
            parts = line.split()
            if len(parts) >= 5 and parts[1].endswith(suffix) \
                    and parts[3].upper() == "LISTENING":
                if parts[4].isdigit() and int(parts[4]) == pid:
                    return True
        return False
    return None


class BridgeManager:
    """拉起并收尾 `litearm-vr-bridge`。

    可注入的几点 (`runner` / `popen` / `port_open` / `sleep` / `state_dir` /
    `process_identity` / `process_listens`) 只为单元测试 —— 生产路径一个参数都不传。
    """

    def __init__(
        self,
        *,
        command: Optional[str] = None,
        unit: str = UNIT,
        keep: bool = False,
        port: Optional[int] = None,
        runner: Optional[Callable[..., Any]] = None,
        popen: Optional[Callable[..., Any]] = None,
        port_open: Optional[Callable[[int], bool]] = None,
        sleep: Optional[Callable[[float], None]] = None,
        state_dir: Optional[Path] = None,
        process_identity: Optional[Callable[[int], Optional[str]]] = None,
        process_listens: Optional[Callable[[int, int], Optional[bool]]] = None,
    ) -> None:
        self._command = (command or "").strip() or None
        self._unit = unit
        self._keep = bool(keep)
        self._port = _resolve_port(port)
        self._run = runner or subprocess.run
        self._popen = popen or subprocess.Popen
        self._port_open = port_open or _port_open
        self._sleep = sleep or time.sleep
        self._state_dir = Path(state_dir) if state_dir is not None else _default_state_dir()
        self._process_identity = process_identity or _process_identity
        self._process_listens = process_listens or _pid_listens_on
        self._proc: Optional[Any] = None
        self._started_by_us = False
        #: 上一次会话留下的桥被接管时, 这里存它的标记 (停的时候按标记里的 mode 走).
        self._adopted: Optional[Dict[str, Any]] = None
        #: 只缓存**确定**的答案 (loaded / not-found); 一次临时 systemctl 失败不缓存。
        self._unit_loaded: Optional[bool] = None
        #: `start()` 的结局; 页面经 `vr_conn` 的 `bridge` 字段读它 (issue #14)。
        self._status: Optional[BridgeStatus] = None

    # ------------------------------------------------------------------ 探询
    @property
    def started_by_us(self) -> bool:
        return self._started_by_us

    @property
    def status(self) -> Optional[BridgeStatus]:
        """`start()` 的结局; `None` = 还没跑过。"""
        return self._status

    @property
    def port(self) -> int:
        """判活/等就绪用的 WebSocket 端口。"""
        return self._port

    @property
    def owner_file(self) -> Path:
        """本次端口的归属标记路径 (测试与排障要看它到底记了什么)。

        按端口分文件：现场改 `--bridge-port` 时，旧端口那份标记不会被新启动覆盖，
        旧桥仍然"被记得"，下次用旧端口启动还能接管并收掉它。
        """
        return self._state_dir / OWNER_FILE_TEMPLATE.format(port=int(self._port))

    def _systemctl(self, *args: str, timeout: float = _SYSTEMCTL_TIMEOUT_S) -> Any:
        return self._run(["systemctl", "--user", *args],
                         capture_output=True, text=True, timeout=timeout)

    def _unit_is_loaded(self) -> bool:
        if self._unit_loaded is not None:
            return self._unit_loaded
        try:
            completed = self._systemctl("show", "-p", "LoadState", "--value",
                                        self._unit)
        except (OSError, subprocess.SubprocessError):
            # 临时失败 (总线没起来 / 超时) 不等于"没装": 不缓存, 下次再问。
            return False
        state = (completed.stdout or "").strip()
        if state == "loaded":
            self._unit_loaded = True
            return True
        if state in ("not-found", "masked"):
            self._unit_loaded = False
            return False
        # 有返回码但 LoadState 不明确: 同样按临时失败处理, 不缓存。
        return False

    @property
    def available(self) -> bool:
        """这台机器上有没有可拉起的桥 (显式命令, 或已装的 systemd 单元)。"""
        return self._command is not None or self._unit_is_loaded()

    def _unit_properties(self, *names: str) -> Dict[str, str]:
        """`systemctl show -p NAME ...` → {NAME: value}; 查询失败返回空 dict.

        不用 `--value`: 一次问多个属性时 `--value` 只给裸值, 对不上名字。空 dict 与
        "属性是空串"是两件事 —— 前者按临时失败处理, 后者是 systemd 的明确回答。
        """
        args: List[str] = ["show"]
        for name in names:
            args.extend(["-p", name])
        args.append(self._unit)
        try:
            completed = self._systemctl(*args)
        except (OSError, subprocess.SubprocessError):
            return {}
        if completed.returncode != 0:
            return {}
        props: Dict[str, str] = {}
        for line in (completed.stdout or "").splitlines():
            key, sep, value = line.partition("=")
            if sep:
                props[key.strip()] = value.strip()
        return props

    def _unit_active(self) -> bool:
        try:
            completed = self._systemctl("is-active", "--quiet", self._unit)
        except (OSError, subprocess.SubprocessError):
            return False
        return completed.returncode == 0

    def _any_ready_port(self) -> bool:
        return self._port_open(self._port)

    def is_ready(self) -> bool:
        """桥的 WebSocket 端口是否已经在听。"""
        return self._any_ready_port()

    def is_running(self) -> bool:
        if self._command is not None:
            # 本进程拉起的进程还活着就是在跑; 别人那份只能看配置的端口。
            if self._proc is not None and self._proc.poll() is None:
                return True
            return self._any_ready_port()
        props = self._unit_properties("ActiveState")
        if props:
            return props.get("ActiveState", "") in _RUNNING_UNIT_STATES
        return self._unit_active()

    # ------------------------------------------------------------------ 归属标记
    def _read_owner(self) -> Optional[Dict[str, Any]]:
        """读归属标记; 文件不存在 / 坏掉 / 版本不认识都当没有."""
        try:
            data = json.loads(self.owner_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(data, dict) or data.get("version") != _OWNER_VERSION:
            return None
        if data.get("mode") not in ("command", "systemd"):
            return None
        return data

    def _write_owner(self, record: Dict[str, Any]) -> None:
        """原子地写标记: 崩溃在写一半时, 下次读到的要么是旧标记, 要么是完整的新标记."""
        path = self.owner_file
        tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        # 记下**写这份标记的 daemon**。下一次会话看到 owner 还活着时不能接管：
        # 另一个 studio 可能正用着这条桥（review #24 Medium 1）。
        record = {
            **record,
            "owner_pid": os.getpid(),
            "owner_identity": self._process_identity(os.getpid()),
        }
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(json.dumps({"version": _OWNER_VERSION, **record}),
                           encoding="utf-8")
            os.replace(tmp, path)
        except OSError as exc:
            log.warning("写入 VR 桥归属标记失败 (%s): %s", path, exc)
            try:
                tmp.unlink()
            except OSError:
                pass

    def _clear_owner(self) -> None:
        try:
            self.owner_file.unlink()
        except FileNotFoundError:
            return
        except OSError as exc:
            log.warning("清除 VR 桥归属标记失败 (%s): %s", self.owner_file, exc)

    def _owner_is_live(self, record: Dict[str, Any]) -> bool:
        """写这份标记的 daemon 是否还活着（按 PID + 进程指纹核对）。"""
        owner_pid = _int_or_0(record.get("owner_pid"))
        if owner_pid <= 0:
            return False
        identity = record.get("owner_identity")
        if identity:
            # 指纹读不到 = 进程已退出 / 僵尸；两种都不该被当成活着的 owner。
            return self._process_identity(owner_pid) == identity
        return _pid_alive(owner_pid) is True

    def _adopt_left_over(self) -> bool:
        """上一次会话留下的桥还活着就接管它 (退出时收掉); 不是我们的则不动.

        接管 = `_started_by_us` 置真, 停的时候按标记里的 mode 走 —— 命令式按
        PID + 进程指纹, systemd 按单元。标记对不上 (进程没了、PID 被复用、单元被
        重起过) 时清掉, 后续按"别人的桥"处理。
        """
        record = self._read_owner()
        if record is None:
            return False
        # 端口不同的标记属于另一套配置; 留着, 别让这次启动把它当垃圾清了。
        if _int_or_0(record.get("port")) != self._port:
            return False
        owner_pid = _int_or_0(record.get("owner_pid"))
        if owner_pid > 0 and owner_pid != os.getpid() and self._owner_is_live(record):
            # 另一个 studio 还在用这条桥：复用可以，但绝不能接管后在它退出时停掉。
            log.info("VR 桥由仍在运行的 studio (pid %d) 管理, 本次复用而不接管",
                     owner_pid)
            return False
        mode = record.get("mode")
        if mode == "command":
            pid = _int_or_0(record.get("pid"))
            identity = record.get("identity")
            if pid <= 0 or not identity:
                self._clear_owner()
                return False
            current = self._process_identity(pid)
            if current is None:
                if _pid_alive(pid) is False:
                    self._clear_owner()
                else:
                    log.warning("无法核对上一次会话留下的 VR 桥进程 %d, 本次不接管",
                                pid)
                return False
            if current != identity:
                self._clear_owner()
                return False
            self._adopted = record
            self._started_by_us = True
            log.info("接管上一次会话留下的 VR 桥进程 (pid %d)", pid)
            return True
        # systemd
        invocation = record.get("invocation_id")
        if not invocation:
            self._clear_owner()
            return False
        props = self._unit_properties("InvocationID", "ActiveState")
        if not props:
            # systemctl 临时失败: 标记先留着, 下次再试。
            return False
        if props.get("InvocationID") != invocation:
            # 单元被别处 start/restart 过 —— 现在跑的那一份不是我们拉起的。
            self._clear_owner()
            return False
        if props.get("ActiveState", "") not in _RUNNING_UNIT_STATES:
            self._clear_owner()
            return False
        self._adopted = record
        self._started_by_us = True
        log.info("接管上一次会话留下的 VR 桥单元 %s", self._unit)
        return True

    def _record_command_owner(self) -> None:
        if self._proc is None:
            return
        pid = int(self._proc.pid)
        self._write_owner({
            "mode": "command",
            "port": self._port,
            "pid": pid,
            "identity": self._process_identity(pid),
            "command": self._command,
        })

    def _record_unit_owner(self) -> None:
        props = self._unit_properties("InvocationID", "MainPID")
        invocation = props.get("InvocationID") or None
        if not invocation:
            log.warning("读不到 %s 的 InvocationID, 本次无法留下归属标记", self._unit)
        self._write_owner({
            "mode": "systemd",
            "port": self._port,
            "invocation_id": invocation,
            "main_pid": _int_or_0(props.get("MainPID")) or None,
        })

    # ------------------------------------------------------------------ 就绪
    def _systemd_pre_start(self) -> Optional[str]:
        """启动单元之前先分清: 它已经在跑 (reused)、端口被外人占着, 还是该我们起.

        返回 ``"reused"`` / ``"port_occupied"`` / ``None`` (由调用方 start)。
        """
        port_open = self._any_ready_port()
        props = self._unit_properties("ActiveState", "MainPID")
        state = props.get("ActiveState", "")
        main_pid = _int_or_0(props.get("MainPID"))
        running = state in _RUNNING_UNIT_STATES if state else self._unit_active()
        if running:
            if port_open:
                # 有进程在答端口, 但它得是这个单元的 MainPID 才算"单元就绪"。
                # 单元正处在 auto-restart 的间隙 (MainPID=0) 而端口被外人占着, 正是
                # issue #21 的现场: Restart=always 的单元因 EADDRINUSE 一直崩。
                if main_pid <= 0 or self._process_listens(main_pid, self._port) is False:
                    return "port_occupied"
            return "reused"
        if port_open:
            # 单元没在跑, 端口却有人答: 手工起的桥 / 上一次会话留下的命令式桥。
            return "port_occupied"
        return None

    def _wait_ready(self, timeout_s: Optional[float] = None) -> str:
        """等桥就绪; 返回 ``"ready"`` / ``"timeout"`` / ``"exited"`` / ``"foreign_port"``.

        systemd 路径不只是"端口有人答": 还要核对单元自己的 MainPID 就是那个监听者
        (issue #21)。端口被别人占着时立即报 ``foreign_port``, 不把崩溃循环说成就绪。
        """
        timeout_s = READY_TIMEOUT_S if timeout_s is None else timeout_s
        deadline = time.monotonic() + timeout_s
        next_active_check = time.monotonic() + 1.0
        while True:
            if self._proc is not None and self._proc.poll() is not None:
                return "exited"
            if self._any_ready_port():
                if self._command is not None:
                    return "ready"
                props = self._unit_properties("ActiveState", "MainPID")
                state = props.get("ActiveState", "")
                main_pid = _int_or_0(props.get("MainPID"))
                if main_pid > 0 and self._process_listens(main_pid, self._port) is False:
                    return "foreign_port"
                # 只在单元确实 active 且 MainPID 落定时才认就绪。activating /
                # reloading 期间 MainPID 可能是 0，此时答端口的是谁还不知道；
                # 把"端口有人答"当成 ready 正是 issue #21 的原始错误。
                if state in _RUNNING_UNIT_STATES and main_pid > 0:
                    return "ready"
            now = time.monotonic()
            if self._command is None and now >= next_active_check:
                if not self._unit_active():
                    return "exited"
                next_active_check = now + 1.0
            if now >= deadline:
                return "timeout"
            self._sleep(0.2)

    # ------------------------------------------------------------------ 起停
    def start(self) -> bool:
        """确保桥在跑并就绪。返回"现在是否可用"。

        * 上一次会话留下、这次仍在跑的桥: 接管, 退出时停掉 (issue #21)。
        * 启动前就在跑 (systemd 自启 / 现场手工): 复用, 不接管、不停。
        * 本次拉起: 等 WebSocket 端口就绪; 失败或超时则收掉本次拉起的那一份,
          绝不把"进程 fork 成功"当成"桥起来了"。
        * 端口被单元之外的进程占着: 报 ``port_occupied``, 不乱 start 单元,
          也不把别人的桥当成自己的。
        """
        if not self.available:
            log.info("VR 桥未安装 (没有 %s 单元, 也没设 %s), 本次由界面自行等待桥上线",
                     self._unit, CMD_ENV)
            self._status = BridgeStatus("not_installed", mode="none",
                                        port=self._port, command=self._command)
            return False
        mode = "command" if self._command is not None else "systemd"
        if self._adopt_left_over():
            # 接管成功, 但端口未必在它手里 (可能被另一个进程占着)。状态照实报。
            self._status = BridgeStatus(self._adopted_status(), mode=self._adopted_mode(),
                                        port=self._port, command=self._command)
            return True
        if self._command is not None:
            if self._any_ready_port():
                # 已在跑的不归我们管: 退出时也不去停它 (可能是开机自启或现场手工起的)。
                log.info("VR 桥已在运行, 复用它；本次退出不会停它")
                self._status = BridgeStatus("reused", mode=mode, port=self._port,
                                            command=self._command)
                return True
            started = self._start_command()
        else:
            outcome = self._systemd_pre_start()
            if outcome == "reused":
                log.info("VR 桥单元已在运行, 复用它；本次退出不会停它")
                self._status = BridgeStatus("reused", mode=mode, port=self._port,
                                            command=self._command)
                return True
            if outcome == "port_occupied":
                log.warning("端口 %d 被单元之外的进程占着: 不启动 %s, 也不停它",
                            self._port, self._unit)
                obs.warning(obs.BRIDGE_START_FAILED,
                            body="VR 桥端口被其他进程占用",
                            fields={"mode": mode, "port": self._port,
                                    "reason": "port_occupied"})
                self._status = BridgeStatus("port_occupied", mode=mode,
                                            port=self._port, command=self._command)
                # 端口有进程在答: 按旧行为复用它, 只是不再声称"我们自己拉起的"。
                return True
            started = self._start_unit()
        if not started:
            self._status = BridgeStatus("start_failed", mode=mode, port=self._port,
                                        command=self._command)
            return False
        outcome = self._wait_ready()
        if outcome == "ready":
            if self._command is None:
                # MainPID 可能到端口就绪时才落定, 补记一次。
                self._record_unit_owner()
            log.info("VR 桥已就绪 (端口 %d)", self._port)
            obs.info(obs.BRIDGE_STARTED, body="VR 桥已就绪",
                     fields={"mode": mode, "port": self._port})
            self._status = BridgeStatus("ready", mode=mode, port=self._port,
                                        command=self._command)
            return True
        if outcome == "foreign_port":
            log.warning("端口 %d 不是 %s 的 MainPID 在听: 单元可能因 EADDRINUSE 崩溃重启, "
                        "本次不把它说成就绪", self._port, self._unit)
            obs.warning(obs.BRIDGE_START_FAILED, body="VR 桥端口被其他进程占用",
                        fields={"mode": mode, "port": self._port,
                                "reason": "port_occupied"})
            self._status = BridgeStatus("port_occupied", mode=mode, port=self._port,
                                        command=self._command)
            self.stop(force=True)
            # 端口上确实有进程在答 (只是不是我们的单元): 与启动前的判断保持一致。
            return True
        log.warning("VR 桥已拉起但 %gs 内未在端口 %d 就绪, 收掉本次拉起的那份",
                    READY_TIMEOUT_S, self._port)
        obs.warning(obs.BRIDGE_START_FAILED, body="VR 桥拉起后未就绪",
                    fields={"mode": mode, "port": self._port,
                            "reason": "ready_timeout"})
        self._status = BridgeStatus("ready_timeout", mode=mode, port=self._port,
                                    command=self._command)
        self.stop(force=True)
        return False

    def _adopted_mode(self) -> str:
        return str((self._adopted or {}).get("mode") or "")

    def _adopted_status(self) -> str:
        """接管后的状态: 端口归它才算 adopted, 被别的进程占着就是 port_occupied."""
        record = self._adopted or {}
        if not self._any_ready_port():
            return "adopted"
        if record.get("mode") == "command":
            pid = _int_or_0(record.get("pid"))
            if pid > 0 and self._process_listens(pid, self._port) is False:
                return "port_occupied"
            return "adopted"
        props = self._unit_properties("MainPID")
        main_pid = _int_or_0(props.get("MainPID")) or _int_or_0(record.get("main_pid"))
        if main_pid <= 0 or self._process_listens(main_pid, self._port) is False:
            return "port_occupied"
        return "adopted"

    def _start_command(self) -> bool:
        assert self._command is not None
        argv: List[str] = shlex.split(self._command)
        try:
            self._proc = self._popen(argv, start_new_session=True)
        except (OSError, ValueError) as exc:
            log.warning("拉起 VR 桥失败 (%s): %s", self._command, exc)
            obs.warning(obs.BRIDGE_START_FAILED,
                        body=f"拉起 VR 桥失败: {exc}",
                        fields={"mode": "command", "command": self._command})
            return False
        self._started_by_us = True
        # 先记归属再等就绪: 崩溃/强杀发生在等待期间时, 下一次会话仍认得出它。
        self._record_command_owner()
        log.info("已拉起 VR 桥进程, 等待端口 %d 就绪", self._port)
        return True

    def _start_unit(self) -> bool:
        try:
            completed = self._systemctl("start", self._unit,
                                        timeout=_SYSTEMCTL_ACTION_TIMEOUT_S)
        except (OSError, subprocess.SubprocessError) as exc:
            log.warning("启动 %s 失败: %s", self._unit, exc)
            obs.warning(obs.BRIDGE_START_FAILED,
                        body=f"启动 VR 桥服务失败: {exc}",
                        fields={"mode": "systemd", "unit": self._unit})
            return False
        if completed.returncode != 0:
            detail = ((completed.stderr or completed.stdout or "").strip()
                      or f"systemctl 返回 {completed.returncode}")
            log.warning("启动 %s 失败: %s", self._unit, detail)
            obs.warning(obs.BRIDGE_START_FAILED,
                        body=f"启动 VR 桥服务失败: {detail}",
                        fields={"mode": "systemd", "unit": self._unit,
                                "returncode": int(completed.returncode)})
            return False
        self._started_by_us = True
        self._record_unit_owner()
        log.info("已启动 VR 桥服务 %s, 等待端口 %d 就绪", self._unit, self._port)
        return True

    def stop(self, *, force: bool = False) -> None:
        """停掉**本程序拉起的**桥 (含上一次会话留下、本次接管的)。

        ``force`` 用于启动失败后的清理: 此时即使 ``--keep-bridge`` 也不留。
        不是自己拉起的一律不动; 停成功才清归属标记 (停失败就留着, 下次再试)。
        """
        if not self._started_by_us:
            return
        self._started_by_us = False
        record = self._adopted
        self._adopted = None
        if self._keep and not force:
            log.info("%s 已设置, 退出后保留 VR 桥", KEEP_ENV)
            kept_mode = str((record or {}).get("mode") or
                            ("command" if self._proc else "systemd"))
            obs.info(obs.BRIDGE_KEPT, body="退出后保留 VR 桥",
                     fields={"mode": kept_mode})
            return
        if self._proc is not None:
            stopped = self._stop_command()
        elif record is not None and record.get("mode") == "command":
            stopped = self._stop_owned_command(record)
        else:
            expected = (
                record.get("invocation_id")
                if record is not None and record.get("mode") == "systemd"
                else None
            )
            stopped = self._stop_unit(expected_invocation=expected)
        if stopped:
            self._clear_owner()

    def _stop_unit(self, *, expected_invocation: Optional[str] = None) -> bool:
        if expected_invocation:
            # 接管后单元可能被别处 restart 过；现在跑的那一份不是我们拉起的，
            # 不能按旧 InvocationID 去停它。
            props = self._unit_properties("InvocationID")
            if not props:
                log.warning("无法核对 %s 的 InvocationID, 本次不停止", self._unit)
                return False
            current = props.get("InvocationID") or ""
            if current and current != expected_invocation:
                log.info("VR 桥单元已被别处重启 (InvocationID %s != %s), 本次不停止",
                         current, expected_invocation)
                return True
        try:
            completed = self._systemctl("stop", self._unit,
                                        timeout=_SYSTEMCTL_ACTION_TIMEOUT_S)
        except (OSError, subprocess.SubprocessError) as exc:
            log.warning("停止 %s 失败: %s", self._unit, exc)
            obs.warning(obs.BRIDGE_STOP_FAILED,
                        body=f"停止 VR 桥服务失败: {exc}",
                        fields={"mode": "systemd", "unit": self._unit})
            return False
        if completed.returncode != 0:
            detail = ((completed.stderr or completed.stdout or "").strip()
                      or f"systemctl 返回 {completed.returncode}")
            log.warning("停止 %s 失败: %s", self._unit, detail)
            obs.warning(obs.BRIDGE_STOP_FAILED,
                        body=f"停止 VR 桥服务失败: {detail}",
                        fields={"mode": "systemd", "unit": self._unit,
                                "returncode": int(completed.returncode)})
            return False
        log.info("已停止 VR 桥服务 %s", self._unit)
        obs.info(obs.BRIDGE_STOPPED, body="已停止 VR 桥服务",
                 fields={"mode": "systemd", "unit": self._unit})
        return True

    def _stop_command(self) -> bool:
        proc, self._proc = self._proc, None
        if proc is None:
            return True
        if proc.poll() is not None:
            return True
        try:
            if os.name == "posix":
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            else:
                proc.terminate()
        except (OSError, ProcessLookupError):
            return True
        try:
            proc.wait(timeout=STOP_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            try:
                if os.name == "posix":
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                else:
                    proc.kill()
            except (OSError, ProcessLookupError):
                pass
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                log.warning("VR 桥进程 %.0fs 内没有退出, 不再等它", STOP_TIMEOUT_S)
                return False
        log.info("已停止 VR 桥进程")
        obs.info(obs.BRIDGE_STOPPED, body="已停止 VR 桥进程", fields={"mode": "command"})
        return True

    def _stop_owned_command(self, record: Dict[str, Any]) -> bool:
        """停掉上一次会话留下的命令式桥 (没有 Popen 句柄, 只能按 PID + 指纹)."""
        pid = _int_or_0(record.get("pid"))
        identity = record.get("identity")
        if pid <= 0 or not identity:
            return True
        if self._process_identity(pid) != identity:
            # 进程已经没了 / PID 被复用: 没有我们的东西要停。
            return True
        if os.name == "posix":
            try:
                # 拉起时用了 start_new_session, 所以 pid 就是进程组 id。
                os.killpg(pid, signal.SIGTERM)
            except ProcessLookupError:
                return True
            except OSError as exc:
                log.warning("停止上一次会话留下的 VR 桥进程 %d 失败: %s", pid, exc)
                obs.warning(obs.BRIDGE_STOP_FAILED,
                            body=f"停止 VR 桥进程失败: {exc}",
                            fields={"mode": "command", "pid": pid})
                return False
        else:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                return True
            except OSError as exc:
                log.warning("停止上一次会话留下的 VR 桥进程 %d 失败: %s", pid, exc)
                obs.warning(obs.BRIDGE_STOP_FAILED,
                            body=f"停止 VR 桥进程失败: {exc}",
                            fields={"mode": "command", "pid": pid})
                return False
        deadline = time.monotonic() + STOP_TIMEOUT_S
        while time.monotonic() < deadline:
            if self._process_identity(pid) != identity:
                log.info("已停止上一次会话留下的 VR 桥进程 (pid %d)", pid)
                obs.info(obs.BRIDGE_STOPPED, body="已停止 VR 桥进程",
                         fields={"mode": "command", "pid": pid})
                return True
            self._sleep(0.2)
        if os.name == "posix":
            try:
                os.killpg(pid, signal.SIGKILL)
            except (OSError, ProcessLookupError):
                pass
        else:
            try:
                os.kill(pid, signal.SIGKILL)
            except (OSError, ProcessLookupError):
                pass
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if self._process_identity(pid) != identity:
                log.info("已停止上一次会话留下的 VR 桥进程 (pid %d)", pid)
                obs.info(obs.BRIDGE_STOPPED, body="已停止 VR 桥进程",
                         fields={"mode": "command", "pid": pid})
                return True
            self._sleep(0.2)
        log.warning("VR 桥进程 %.0fs 内没有退出, 不再等它 (pid %d)",
                    STOP_TIMEOUT_S, pid)
        return False
