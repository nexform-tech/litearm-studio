"""应用内更新 —— 检查、下载、校验与安装。

契约见 `docs/OTA.md`。这个模块做四件事, 风险依次升高, 所以状态机把它们分得清清楚楚:

1. **检查** —— 启动时后台拉一次发布清单, 与当前版本比较; 失败静默。
2. **下载** —— 流式写入 `<target>.new.part`, 边下边算 SHA-256, 尺寸与哈希都匹配后
   才改名为最终文件。取消或任何失败都会删掉半成品。
3. **安装** —— 便携版复制当前可执行文件到临时目录, 拉起 `--apply-update` helper;
   旧进程退出后 helper 复查哈希、换入新文件并用原参数重启。`.deb` 先校验包身份,
   再走 `pkexec apt-get`, 成功后用 helper 等父进程退出并运行 launcher。
4. **状态** —— 一份状态由 :class:`Updater` 持有。HTTP 层 (`server.py`) 只负责读快照、
   投递动作; 检查/下载/安装都在后台线程里跑, 不占事件循环, 也不挡窗口和串口会话。

清单地址默认是 GitHub 的 `releases/latest/download/` 路由 (见
:data:`PRODUCTION_UPDATE_BASE_URL`)。**不要**改成 `api.github.com` 的 latest 端点:
未认证 API 每小时每 IP 只有 60 次, 一个 NAT 后面的机群会把它耗尽; 下载路由不消耗
这个额度, 而且同样会跳过 draft 与 prerelease。

这是本包**第二个**出网的模块 (第一个是 `activation`)。请求是匿名的: 没有设备 UID、
许可证、联系人、主机名或日志数据。检查失败一律静默 —— 离线不是错误, 界面上不该
因此弹任何东西。

安全边界: 清单与产物都只走 HTTPS (重定向也一样), 产物名字必须是一个安全的文件名,
`.deb` 必须通过 `dpkg-deb` 的身份校验, 便携版 helper 在替换前再验一次哈希。安装前
的硬闸门 (运动在飞 / 固件升级中) 与需要确认的警告 (臂仍使能 / 夹爪夹持) 在
`server.py` 的 `/api/update/apply` 里; helper 只执行已经写进配置的动作。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import platform as platform_module
import re
import shlex
import shutil
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Sequence, Tuple

from . import obs

log = logging.getLogger("litearm_studio_daemon.updates")

#: 生产清单的 base。GitHub 的 `latest/download` 路由会重定向到最新 release 的产物,
#: 不需要 API 额度, 也不会命中 draft / prerelease。
PRODUCTION_UPDATE_BASE_URL = (
    "https://github.com/nexform-tech/litearm-studio/releases/latest/download/"
)

#: 按平台清单 (schema 1) 的格式版本。只增不改: 发布分支上的生成器可能比客户机器上
#: 的更新器新, 旧客户端必须还能读懂新清单。真要破坏兼容性, 先用 `minimumVersion` 把
#: 旧客户端强制升级过去。
MANIFEST_SCHEMA = 1

#: 合并清单 (`latest.json`, 一份覆盖所有平台) 的格式版本。客户端先读它; 404 时回退
#: 到按平台的 `latest-<platform>.json` —— 旧 release 只有后者, 过渡期两种都会发。
COMBINED_MANIFEST_SCHEMA = 2

#: 清单签名格式。约定与清单本身一样: 只增不改。
SIGNATURE_SCHEMA = 1

#: PKCS#1 v1.5 里 SHA-256 的 DigestInfo 前缀。验证只做**比较**, 不做签名, 所以
#: 不需要引入 cryptography; 见 `verify_manifest_signature`。
_SHA256_DIGEST_INFO_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")

#: 拉清单的超时。这是启动路径上的一个后台请求, 短超时比"等它慢慢来"重要。
MANIFEST_TIMEOUT_S = 5.0

#: 清单本身的上限。正常只有几百字节; 超过这个数说明对面不是我们的清单。
MAX_MANIFEST_BYTES = 64 * 1024

#: 单个产物的上限。与发布物的 ~22 MB 相比留足余量, 同时给"清单指向一个巨大的
#: 文件"一个明确的拒绝点。
MAX_ASSET_BYTES = 300 * 1024 * 1024

#: 下载分块。22 MB 的产物按这个粒度只需要几百次状态更新, 页面看起来仍是连续的,
#: 而每次 `read` 都不至于长期占住 GIL。
DOWNLOAD_CHUNK_BYTES = 256 * 1024

#: 单次读操作的超时。它是**读超时**, 不是整个下载的截止时间 —— 慢镜像只要在动,
#: 就不该被一个总时限砍掉。
DOWNLOAD_TIMEOUT_S = 30.0

#: 安装 helper 等待父进程退出的上限。`.deb` 的 pkexec 认证对话框可能开着很久,
#: 但 helper 只在认证**成功之后**才被拉起 (见 `_apply_deb`), 所以这里只需要覆盖
#: "窗口关闭 → 进程收尾"的那几秒。留足余量是为了慢机器与杀毒软件扫描。
HELPER_WAIT_S = 300.0
HELPER_POLL_S = 0.2

#: 便携版重启后, helper 等新进程报告"已经起来"的上限。新版本在窗口/HTTP 就绪时
#: 写一个健康标记 (见 `mark_startup_healthy`); 标记没来且进程已经退出, 就回滚。
#: 超时但进程还活着时**不回滚** —— 慢机器不是坏版本。
HEALTH_WAIT_S = 30.0
HEALTH_POLL_S = 0.1

#: 新进程写健康标记用的环境变量。由 helper 传给新进程。
UPDATE_HEALTH_ENV = "LITEARM_STUDIO_UPDATE_HEALTH_FILE"

#: helper 副本与下载目录的临时目录前缀。两个前缀也用于清理: helper 结束后删掉
#: 自己的目录; 崩溃/失败留下的旧目录由下一次更新前扫掉 (24h 之前的不可能是活进程)。
HELPER_TMP_PREFIX = "litearm-update-helper-"
UPDATE_TMP_PREFIX = "litearm-studio-update-"

#: 旧临时目录多久算作遗留。helper 与下载都是"分钟级"的动作; 24 小时之前的目录
#: 不可能还有进程在用, 可以放心删掉。
STALE_TMP_AGE_S = 24 * 60 * 60.0

#: helper 配置文件的格式。与清单一样只增不改: 旧版本装出来的更新器会把这份配置
#: 交给新版本的 helper (或反过来), 字段只许追加可选项。
HELPER_SCHEMA = 1

#: `.deb` 的身份。更新 `.deb` 前必须确认清单指向的确实是我们的包, 而不是一个
#: 名字对、内容不对的产物。见 `_assert_deb_identity`。
DEB_PACKAGE = "litearm-studio"
DEB_LAUNCHER = Path("/usr/bin/litearm-studio")
APT_GET = Path("/usr/bin/apt-get")

#: 强制更新 (`required`) 期间**拒绝**的命令。只挡"升能量/会让机械臂动"的那些:
#: `estop` / `disable` / `stop_jog` / 只读 / 固件操作必须始终可达, 否则操作员在
#: 更新前连安全收尾都做不了。
REQUIRED_UPDATE_BLOCKED_COMMANDS = frozenset({
    "enable", "home", "movej", "movej_sync", "movel", "move_path", "reset", "zero_g_start",
    "trajectory_replay",
    "zero_auto", "zero_manual_start", "zero_jog", "zero_manual_write",
    "gripper.enable", "gripper.open", "gripper.close", "gripper.grasp",
    "gripper.move_to", "gripper.release", "gripper.set_zero_gravity",
    "gripper.write_zero",
})

#: 安装已提交 (`applying`) 期间拒绝的命令。运动/升能量已在
#: `REQUIRED_UPDATE_BLOCKED_COMMANDS` 里; 这里补上**会被重启掐断**的写操作, 以及
#: 在待重启的臂上改变控制参数的写操作 —— 最要紧的是 `firmware_upgrade`: `.deb` 的
#: pkexec/apt-get 可能开着几分钟, 期间另一个人发起的运动会在安装完成、窗口关闭时
#: 被切断; 而 DFU 擦写中途被打断会把控制器留在 bootloader 里。急停/失能/只读仍然
#: 放行 (它们只会让机器更安全)。
APPLY_BLOCKED_COMMANDS = REQUIRED_UPDATE_BLOCKED_COMMANDS | frozenset({
    "activate", "firmware_upgrade", "reset_factory_params", "save_params",
    "set_gravity_scale", "set_gravity_vector", "set_inertia_scale",
    "set_joint_limits", "set_joint_param", "set_payload",
})


def command_blocked_by_required_update(method: str) -> bool:
    """这条命令是否要被"必须先更新"挡住。"""
    return method in REQUIRED_UPDATE_BLOCKED_COMMANDS


def command_blocked_by_update_apply(method: str) -> bool:
    """安装进行中是否要拒绝这条命令。"""
    return method in APPLY_BLOCKED_COMMANDS


#: 只允许这三类地址。`http` 只在显式的本地测试开关下放行, 且只对环回地址。
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_ASSET_NAME_MAX = 255
#: 产物文件名只允许这些字符。**这一条也是路径安全**: 清单里的名字会被拼进下载
#: 目录与 helper 配置, 允许 `/` 或 `..` 就允许写出目标目录。
_ASSET_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]*$")

#: PyInstaller 6.10+ 的进程跟踪变量。父进程把它们留给子进程时, 子进程会把自己
#: 当成旧程序的 worker, 继续用旧的 `_MEI` 目录 —— 父进程一退它就报
#: `Failed to load Python DLL`。拉起 helper 与重新启动新版本前都必须清掉。
_PYI_ENV_VARS = (
    "_PYI_APPLICATION_HOME_DIR",
    "_PYI_ARCHIVE_FILE",
    "_PYI_PARENT_PROCESS_LEVEL",
    "_PYI_SPLASH_IPC",
    "_MEIPASS",
    "_MEIPASS2",
)

#: CPU 架构的规范名。清单文件名用 `amd64` / `arm64`, 与 Debian 和发布产物的命名
#: 一致; 认不出的值原样返回, 这样"没有这个平台的清单"会以 404 的形式出现, 而不是
#: 被悄悄当成 amd64。
_ARCH_NAMES = {
    "x86_64": "amd64",
    "amd64": "amd64",
    "aarch64": "arm64",
    "arm64": "arm64",
}

#: `Updater.check` 的名字里那个 `fetch` 的签名: (url, timeout) -> 响应字节。
Fetch = Callable[[str, float], bytes]

#: 产物下载的测试缝: (url, 目标路径, 进度回调, 取消事件) -> None。
#: 生产实现见 `_download_asset`; 单测注入它就不必为每个状态写一个本地 HTTP 服务。
AssetFetcher = Callable[[str, Path, Callable[[int], None], threading.Event], None]

#: 注入时钟的签名, 便于测试断言 `lastCheckedAt`。
Clock = Callable[[], datetime]


class UpdateError(Exception):
    """一次检查失败, 带一个给界面选文案的短码。

    `reason` 是稳定词表 (见 `docs/OTA.md` 与前端 `update:error.*`), `str(e)` 是给
    日志和排障的一句话。界面**不该**把 `str(e)` 当主文案显示 —— 那会把中文写死在
    英文界面上。
    """

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


class DownloadCancelled(Exception):
    """操作员取消了下载。不是错误, 所以不继承 `UpdateError`。"""


class ApplyError(Exception):
    """安装阶段的失败, 带一个给界面选文案的短码。

    与 `UpdateError` 分开是因为两者的处置不同: 检查/下载失败之后可以重试,
    安装失败时下载物通常还完好, 页面要能显示"再试一次"以及需要人工执行时的
    确切命令。
    """

    def __init__(self, reason: str, message: str, *,
                 detail: Optional[str] = None,
                 command: Optional[str] = None):
        super().__init__(message)
        self.reason = reason
        self.detail = detail
        self.command = command

    def as_dict(self) -> Dict[str, Any]:
        return {"reason": self.reason, "message": str(self),
                "detail": self.detail, "command": self.command}


def _loopback_hostname(hostname: Optional[str]) -> bool:
    return (hostname or "").strip().lower() in _LOOPBACK_HOSTS


def _valid_url(value: str, *, allow_insecure: bool) -> bool:
    """清单与产物地址的准入判据: 生产只认 HTTPS; 测试可对环回放行 HTTP。"""
    try:
        parts = urllib.parse.urlsplit(value)
    except ValueError:
        return False
    if not parts.netloc:
        return False
    if parts.scheme == "https":
        return True
    return allow_insecure and parts.scheme == "http" and _loopback_hostname(parts.hostname)


def parse_version(text: str) -> "Version":
    """`v0.26.1` / `0.26.1` → `Version(0, 26, 1)`; 其它形态一律拒绝。

    ⚠ 只接受**纯** `X.Y.Z`。`git describe` 的 `0.26.1-3-gabc`、`0.0.0+dev` 以及
    prerelease 都不是发布产物的版本; 把它们当成发布版本会把"本地开发构建"也拉进
    自动更新, 而更新器只应该服务安装包。
    """
    value = str(text).strip()
    if value.startswith("v"):
        value = value[1:]
    if not _VERSION_RE.fullmatch(value):
        raise ValueError(f"不是 X.Y.Z 形式的版本号: {text!r}")
    major, minor, patch = (int(part) for part in value.split("."))
    return Version(major, minor, patch)


@dataclass(frozen=True, order=True)
class Version:
    """一个只用于比较的发布版本。字段顺序就是排序顺序。"""

    major: int
    minor: int
    patch: int

    def __str__(self) -> str:
        return f"{self.major}.{self.minor}.{self.patch}"


@dataclass(frozen=True)
class UpdatePublicKey:
    """发布清单的验签公钥。

    刻意是一个**很小的 JSON 文档**而不是 PEM: 打包期把它写成一行 Python 常量,
    daemon 不需要 ASN.1 解析, 也不需要 `cryptography`。`n` 是标准 base64 编码的
    大端模数, `e` 是公开指数。
    """

    key_id: str
    n: int
    e: int


def canonical_manifest_bytes(doc: Dict[str, Any]) -> bytes:
    """签名/验签共同覆盖的字节: 去掉 `signature` 后的规范化 JSON。

    规范化规则必须与 `packaging/sign_update_manifest.py` 完全一致:
    键排序、无空格分隔符、UTF-8、不转义非 ASCII。清单里的值只有字符串、整数、
    `null` 和对象, 所以这个序列化是确定的。
    """
    payload = {k: v for k, v in doc.items() if k != "signature"}
    return json.dumps(payload, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def parse_update_public_key(value: Any) -> Optional[UpdatePublicKey]:
    """解析打包期注入的公钥文档; 空值 = 不做签名校验。

    文档形状: `{"keyId": "litearm-2026", "n": "<base64>", "e": 65537}`。
    任何不合规都抛 `ValueError`: 构建期写坏一个公钥, 不应该变成"发布后静默不验签"。
    """
    if value is None or value == "":
        return None
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            raise ValueError("更新公钥不是合法的 JSON") from None
    if not isinstance(value, dict):
        raise ValueError("更新公钥的顶层不是 JSON 对象")
    key_id = value.get("keyId")
    if not isinstance(key_id, str) or not key_id.strip():
        raise ValueError("更新公钥缺少 keyId")
    encoded = value.get("n")
    if not isinstance(encoded, str) or not encoded:
        raise ValueError("更新公钥缺少 n")
    try:
        modulus = int.from_bytes(base64.b64decode(encoded, validate=True), "big")
    except (ValueError, TypeError):
        raise ValueError("更新公钥的 n 不是合法的 base64") from None
    exponent = value.get("e")
    if isinstance(exponent, bool) or not isinstance(exponent, int) or exponent < 3:
        raise ValueError("更新公钥的 e 不合法")
    if modulus.bit_length() < 2048:
        raise ValueError("更新公钥短于 2048 位")
    return UpdatePublicKey(key_id=key_id.strip(), n=modulus, e=exponent)


def verify_manifest_signature(doc: Dict[str, Any],
                              public_key: UpdatePublicKey) -> None:
    """用内置公钥验证清单签名; 不合格抛 `UpdateError("bad-signature")`。

    只实现 RSA PKCS#1 v1.5 + SHA-256 的**验证**方向: `pow()`、一个前缀常量和一次
    定长比较就够了。这也是为什么 daemon 的运行依赖里没有 cryptography。
    """
    signature = doc.get("signature")
    if not isinstance(signature, dict):
        raise UpdateError("signature-missing", "清单没有签名")
    if signature.get("schema") != SIGNATURE_SCHEMA:
        raise UpdateError("bad-signature", "清单签名格式版本不认")
    if signature.get("algorithm") != "rsa-sha256":
        raise UpdateError("bad-signature", "清单签名算法不是 rsa-sha256")
    if signature.get("keyId") != public_key.key_id:
        raise UpdateError("bad-signature", "清单签名用的不是当前公钥")
    encoded = signature.get("value")
    if not isinstance(encoded, str) or not encoded:
        raise UpdateError("bad-signature", "清单签名值为空")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, TypeError):
        raise UpdateError("bad-signature", "清单签名不是合法的 base64") from None

    width = (public_key.n.bit_length() + 7) // 8
    if len(raw) != width:
        raise UpdateError("bad-signature", "清单签名长度与公钥不匹配")
    number = int.from_bytes(raw, "big")
    if number >= public_key.n:
        raise UpdateError("bad-signature", "清单签名数值越界")
    encoded_message = pow(number, public_key.e, public_key.n).to_bytes(width, "big")

    digest = hashlib.sha256(canonical_manifest_bytes(doc)).digest()
    digest_info = _SHA256_DIGEST_INFO_PREFIX + digest
    padding_length = width - len(digest_info) - 3
    if padding_length < 8:
        raise UpdateError("bad-signature", "公钥太短, 放不下 SHA-256 签名")
    expected = b"\x00\x01" + (b"\xff" * padding_length) + b"\x00" + digest_info
    if not hmac.compare_digest(encoded_message, expected):
        raise UpdateError("bad-signature", "清单签名校验失败")


def _baked_update_public_key() -> Optional[UpdatePublicKey]:
    """打包时注入的验签公钥; 源码/未配置的构建返回 `None`。"""
    try:
        from ._build_update_pubkey import __update_pubkey__ as baked  # type: ignore[import-not-found]
    except ImportError:
        return None
    return parse_update_public_key(baked)


def update_public_key() -> Optional[UpdatePublicKey]:
    if not getattr(sys, "frozen", False):
        return None
    return _baked_update_public_key()


@dataclass(frozen=True)
class Manifest:
    """校验过的发布清单 —— 只保留更新器会用到的字段。"""

    version: Version
    tag: str
    channel: str
    notes_url: Optional[str]
    minimum_version: Optional[Version]
    platform: str
    kind: str
    asset_name: str
    asset_url: str
    sha256: str
    size: int


def architecture() -> str:
    """本机 CPU 架构的规范名; 认不出就返回小写原名。"""
    machine = platform_module.machine().strip().lower()
    return _ARCH_NAMES.get(machine, machine)


def platform_key(distribution: str) -> Optional[str]:
    """发布清单的平台键, 例如 `windows-amd64` / `linux-amd64-deb`。

    `deb` 是 Linux 专有的安装形态: 它更新的是 dpkg 拥有的文件, 不能拿便携版的
    产物去替换。返回 `None` 表示这个系统/形态根本没有对应的发布物。
    """
    if sys.platform == "win32":
        base = "windows"
    elif sys.platform.startswith("linux"):
        base = "linux"
    else:
        return None
    key = f"{base}-{architecture()}"
    if distribution == "deb":
        if base != "linux":
            return None
        key += "-deb"
    return key


def distribution() -> str:
    """本进程的安装形态: `portable` / `deb`, 源码运行时是 `source`。

    `.deb` 构建与便携构建是同一个 job 里的两次 PyInstaller 构建, 所以形态由构建期
    注入的 `_build_distribution.py` 决定 (见 `packaging/build.py`)。源码运行没有
    这个文件, 也不该做自动更新。
    """
    if not getattr(sys, "frozen", False):
        return "source"
    try:
        from ._build_distribution import __distribution__ as built  # type: ignore[import-not-found]
    except ImportError:
        built = ""
    value = str(built or os.environ.get("LITEARM_STUDIO_DISTRIBUTION", "portable"))
    value = value.strip().lower()
    return value if value in ("portable", "deb") else "portable"


def _baked_update_base_url() -> str:
    """打包时注入的清单 base; 源码运行时为空。"""
    try:
        from ._build_update_base_url import __update_base_url__ as baked  # type: ignore[import-not-found]
    except ImportError:
        return ""
    return str(baked).strip()


def default_base_url() -> str:
    """没有 `--update-base-url` / `LITEARM_STUDIO_UPDATE_BASE_URL` 时用的地址。

    优先级: **打包期注入 > 内置生产地址**。与激活服务同一套路: 同一份源码可以出
    指向 staging 或企业镜像的包, 终端用户不必设环境变量。
    """
    return _baked_update_base_url() or PRODUCTION_UPDATE_BASE_URL


def _manifest_urls(base_url: str, platform_key_value: str) -> Tuple[str, str]:
    """按尝试顺序返回清单地址: 合并清单 `latest.json`, 再回退到按平台清单。"""
    base = base_url.rstrip("/")
    return (f"{base}/latest.json", f"{base}/latest-{platform_key_value}.json")


def _manifest_version(value: Any) -> Version:
    if not isinstance(value, str):
        raise UpdateError("bad-manifest", "清单缺少合法的 version 字段")
    try:
        return parse_version(value)
    except ValueError as exc:
        raise UpdateError("bad-manifest", str(exc)) from None


def _optional_version(value: Any, field: str) -> Optional[Version]:
    if value is None:
        return None
    if not isinstance(value, str):
        raise UpdateError("bad-manifest", f"清单的 {field} 必须是字符串")
    try:
        return parse_version(value)
    except ValueError as exc:
        raise UpdateError("bad-manifest", str(exc)) from None


def _parse_asset(asset: Any, *, allow_insecure: bool) -> Tuple[str, str, str, int]:
    """校验一个 `asset` 对象; schema 1 与 schema 2 共用。"""
    if not isinstance(asset, dict):
        raise UpdateError("bad-manifest", "清单缺少 asset 对象")
    name = asset.get("name")
    if (not isinstance(name, str) or not name or len(name) > _ASSET_NAME_MAX
            or not _ASSET_NAME_RE.fullmatch(name)):
        # ⚠ 不允许 `/`、`..` 或空名字: 这个名字会被拼进下载目录与 helper 配置。
        #   只检查"非空"会让 `../x` 通过 basename 比较, 然后把文件写到目录外。
        raise UpdateError("bad-manifest", "清单的 asset.name 不合法")
    url = asset.get("url")
    if not isinstance(url, str) or not _valid_url(url, allow_insecure=allow_insecure):
        raise UpdateError("bad-manifest", "清单的 asset.url 不是合法的 HTTPS 地址")
    if urllib.parse.urlsplit(url).path.rsplit("/", 1)[-1] != name:
        raise UpdateError("bad-manifest", "清单的 asset.url 与 asset.name 不是同一个文件")
    sha256 = asset.get("sha256")
    if not isinstance(sha256, str) or not _SHA256_RE.fullmatch(sha256.strip().lower()):
        raise UpdateError("bad-manifest", "清单的 asset.sha256 不是 64 位十六进制")
    size = asset.get("size")
    if isinstance(size, bool) or not isinstance(size, int) or not 0 < size <= MAX_ASSET_BYTES:
        raise UpdateError("bad-manifest", "清单的 asset.size 不是一个合理的字节数")
    return name, url, sha256.strip().lower(), size


def parse_manifest(raw: bytes, *, platform: str, kind: str,
                   allow_insecure: bool = False,
                   public_key: Optional[UpdatePublicKey] = None) -> Manifest:
    """把发布清单的字节解析成 :class:`Manifest`; 任何不合规都抛 :class:`UpdateError`。

    两种清单都认: schema 2 的合并清单 (`latest.json`, 从 `platforms` 里取本平台
    条目) 与 schema 1 的按平台清单 (`latest-<platform>.json`)。

    判据全部**显式且严格**: 形状不对就拒绝, 不猜。一份被猜着解析的清单, 最坏的结果
    是让一台能驱动机械臂的机器去下载另一个程序。

    配置了 `public_key` 时, 签名在**其它字段之前**验证: 一个未签名或被改过的清单,
    不应该先被拿来比较版本、再在别处出问题。
    """
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise UpdateError("bad-manifest", "清单不是合法的 UTF-8 JSON") from None
    if not isinstance(doc, dict):
        raise UpdateError("bad-manifest", "清单的顶层不是 JSON 对象")
    if public_key is not None:
        verify_manifest_signature(doc, public_key)
    schema = doc.get("schema")
    if schema == COMBINED_MANIFEST_SCHEMA:
        platforms = doc.get("platforms")
        if not isinstance(platforms, dict):
            raise UpdateError("bad-manifest", "清单缺少 platforms 对象")
        entry = platforms.get(platform)
        if not isinstance(entry, dict):
            raise UpdateError("bad-manifest", f"清单里没有平台 {platform!r} 的条目")
        if entry.get("kind") != kind:
            raise UpdateError(
                "bad-manifest",
                f"清单的安装形态是 {entry.get('kind')!r}, 本机是 {kind!r}")
        asset = entry.get("asset")
    elif schema == MANIFEST_SCHEMA:
        if doc.get("platform") != platform:
            raise UpdateError(
                "bad-manifest",
                f"清单是给平台 {doc.get('platform')!r} 的, 本机是 {platform!r}")
        if doc.get("kind") != kind:
            raise UpdateError(
                "bad-manifest",
                f"清单的安装形态是 {doc.get('kind')!r}, 本机是 {kind!r}")
        asset = doc.get("asset")
    else:
        raise UpdateError(
            "bad-manifest",
            f"清单 schema 为 {schema!r}, 当前更新器只认 "
            f"{MANIFEST_SCHEMA} / {COMBINED_MANIFEST_SCHEMA}")

    version = _manifest_version(doc.get("version"))
    minimum = _optional_version(doc.get("minimumVersion"), "minimumVersion")

    notes_url = doc.get("notesUrl")
    if notes_url is not None:
        if not isinstance(notes_url, str) or not _valid_url(notes_url,
                                                            allow_insecure=allow_insecure):
            raise UpdateError("bad-manifest", "清单的 notesUrl 不是合法的 HTTPS 地址")

    name, url, sha256, size = _parse_asset(asset, allow_insecure=allow_insecure)

    tag = doc.get("tag")
    if tag is not None and not isinstance(tag, str):
        raise UpdateError("bad-manifest", "清单的 tag 必须是字符串")
    channel = doc.get("channel")
    if channel is not None and not isinstance(channel, str):
        raise UpdateError("bad-manifest", "清单的 channel 必须是字符串")

    return Manifest(
        version=version,
        tag=tag or f"v{version}",
        channel=channel or "stable",
        notes_url=notes_url,
        minimum_version=minimum,
        platform=platform,
        kind=kind,
        asset_name=name,
        asset_url=url,
        sha256=sha256,
        size=size,
    )


class _HttpsOnlyRedirects(urllib.request.HTTPRedirectHandler):
    """重定向也必须留在 HTTPS 上。

    GitHub 的 latest 路由会 302 到 `release-assets.githubusercontent.com`，那仍然是
    HTTPS；但一个镜像完全可以 302 到明文地址。`urlopen` 默认不限制重定向协议，所以
    这层必须自己补 —— 否则"只允许 HTTPS"在第一次 302 之后就不成立了。
    """

    def __init__(self, *, allow_insecure: bool) -> None:
        super().__init__()
        self._allow_insecure = allow_insecure

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not _valid_url(newurl, allow_insecure=self._allow_insecure):
            raise urllib.error.HTTPError(
                newurl, code, "更新源重定向到了非 HTTPS 地址", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _http_get(url: str, timeout: float, *, allow_insecure: bool) -> bytes:
    """标准库的 HTTPS GET —— 与 `activation._post_json` 同一取舍: 不引第三方客户端。

    `urllib` 走系统信任库 (Windows 上 Python 也会加载系统证书), 并遵守
    `HTTPS_PROXY` / `HTTP_PROXY`。错误折成带短码的 :class:`UpdateError`, 由上层计入
    状态; 这里不打印任何东西。
    """
    if not _valid_url(url, allow_insecure=allow_insecure):
        raise UpdateError("insecure-url", f"更新清单地址必须是 HTTPS: {url}")
    request = urllib.request.Request(url, method="GET", headers={
        "Accept": "application/json",
        "User-Agent": "litearm-studio-updater",
        # 清单是一个指向"最新版本"的小文件, 不能让中间层替我们缓存一版旧的。
        "Cache-Control": "no-cache",
        "Pragma": "no-cache",
    })
    try:
        opener = urllib.request.build_opener(
            _HttpsOnlyRedirects(allow_insecure=allow_insecure))
        with opener.open(request, timeout=timeout) as response:  # noqa: S310 - 地址由构建配置/管理员决定
            status = int(getattr(response, "status", 200))
            body = response.read(MAX_MANIFEST_BYTES + 1)
    except urllib.error.HTTPError as exc:
        try:
            exc.read(512)
        finally:
            exc.close()
        if exc.code == 404:
            raise UpdateError("no-manifest", "这个平台没有更新清单") from None
        if exc.code in (403, 429):
            raise UpdateError("rate-limited", f"更新源返回 HTTP {exc.code}") from None
        raise UpdateError("http", f"更新源返回 HTTP {exc.code}") from None
    except urllib.error.URLError as exc:
        reason = exc.reason
        if isinstance(reason, ssl.SSLError):
            raise UpdateError("tls", f"更新源 TLS 校验失败: {reason}") from None
        raise UpdateError("offline", f"连不上更新源: {reason}") from None
    except (TimeoutError, OSError) as exc:
        raise UpdateError("offline", f"连不上更新源: {exc}") from None
    if status != 200:
        raise UpdateError("http", f"更新源返回 HTTP {status}")
    if len(body) > MAX_MANIFEST_BYTES:
        raise UpdateError("bad-manifest", "更新清单过大")
    return body


def _download_asset(url: str, destination: Path, *, expected_size: int,
                    expected_sha256: str, allow_insecure: bool,
                    progress: Callable[[int], None],
                    cancel: threading.Event,
                    timeout: float = DOWNLOAD_TIMEOUT_S) -> None:
    """流式下载一个发布产物, 边下边算 SHA-256, 验证通过才落到最终路径。

    为什么不整段读进内存: 清单允许到 300 MB, 而一台控制机的内存该留给别的东西。
    先写 `<目标>.part`, 校验尺寸与哈希都通过后再 `os.replace` —— 半截文件永远不会
    出现在 helper 会读取的那个名字上。

    取消或任何失败都会删掉 `.part`。因此"磁盘上有个 `.new`"本身就意味着它已经
    通过了一次校验; helper 仍会在替换前再验一次, 那是为了关掉"下载完成 → 替换"
    之间的窗口。
    """
    if not _valid_url(url, allow_insecure=allow_insecure):
        raise UpdateError("insecure-url", f"更新产物地址必须是 HTTPS: {url}")
    if expected_size <= 0 or expected_size > MAX_ASSET_BYTES:
        raise UpdateError("bad-size", f"清单给出的产物大小不合理: {expected_size}")
    if not _SHA256_RE.fullmatch(expected_sha256):
        raise UpdateError("bad-manifest", "清单给出的 sha256 不合法")

    part = destination.with_name(destination.name + ".part")
    try:
        part.unlink()
    except OSError:
        pass
    request = urllib.request.Request(url, method="GET", headers={
        "Accept": "application/octet-stream",
        "User-Agent": "litearm-studio-updater",
        "Cache-Control": "no-cache",
        "Pragma": "no-cache",
    })
    digest = hashlib.sha256()
    received = 0
    try:
        opener = urllib.request.build_opener(
            _HttpsOnlyRedirects(allow_insecure=allow_insecure))
        with opener.open(request, timeout=timeout) as response:  # noqa: S310 - 地址由构建配置/管理员决定
            status = int(getattr(response, "status", 200))
            if status != 200:
                raise UpdateError("http", f"更新源返回 HTTP {status}")
            with part.open("wb") as handle:
                # `.deb` 由 root 的 apt-get 读取, 而 apt 会降权到 `_apt` 沙箱用户;
                # 文件权限跟随 umask, 在 `umask 077` 的机器上会变成 0600, 沙箱用户
                # 读不到。目录已经是 0755, 文件也显式固定为 0644。
                if os.name != "nt" and hasattr(os, "fchmod"):
                    try:
                        os.fchmod(handle.fileno(), 0o644)
                    except OSError:  # pragma: no cover - 特殊文件系统
                        pass
                while True:
                    if cancel.is_set():
                        raise DownloadCancelled()
                    chunk = response.read(DOWNLOAD_CHUNK_BYTES)
                    if not chunk:
                        break
                    received += len(chunk)
                    # 清单是尺寸的唯一权威。超过它就立刻停, 不先写满磁盘再说。
                    if received > expected_size or received > MAX_ASSET_BYTES:
                        raise UpdateError("bad-size", "下载的产物比清单声明的大")
                    digest.update(chunk)
                    handle.write(chunk)
                    progress(received)
        if received != expected_size:
            raise UpdateError(
                "bad-size",
                f"下载的产物是 {received} 字节, 清单声明 {expected_size} 字节")
        actual = digest.hexdigest()
        if actual != expected_sha256:
            raise UpdateError(
                "checksum-mismatch",
                f"产物 SHA-256 不匹配 (期望 {expected_sha256[:12]}…, 实得 {actual[:12]}…)")
        os.replace(part, destination)
    except urllib.error.HTTPError as exc:
        try:
            exc.read(512)
        finally:
            exc.close()
        if exc.code == 404:
            raise UpdateError("no-asset", "这个版本的产物不在更新源上") from None
        if exc.code in (403, 429):
            raise UpdateError("rate-limited", f"更新源返回 HTTP {exc.code}") from None
        raise UpdateError("http", f"更新源返回 HTTP {exc.code}") from None
    except urllib.error.URLError as exc:
        reason = exc.reason
        if isinstance(reason, ssl.SSLError):
            raise UpdateError("tls", f"更新源 TLS 校验失败: {reason}") from None
        raise UpdateError("offline", f"连不上更新源: {reason}") from None
    except (TimeoutError, OSError) as exc:
        # 磁盘满、目录消失、socket 读超时都会落到这里。下载失败不是"安装失败",
        # 页面该给的是"重试下载"。
        raise UpdateError("offline", f"下载失败: {exc}") from None
    finally:
        # 成功时 `.part` 已经被 `os.replace` 移走; 其余所有路径都把它清掉。
        try:
            part.unlink()
        except OSError:
            pass


def _sha256_of_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(DOWNLOAD_CHUNK_BYTES), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _verify_downloaded_file(path: Path, *, sha256: str, size: int) -> None:
    """替换/安装之前再验一次 —— 下载完成与真正使用之间有一个可被改写的窗口。"""
    try:
        info = path.stat()
    except OSError:
        raise ApplyError("not-ready", f"找不到已下载的产物: {path}") from None
    if not stat.S_ISREG(info.st_mode) or info.st_size != size:
        raise ApplyError("bad-download", "已下载产物的尺寸与清单不一致")
    if _sha256_of_file(path) != sha256:
        raise ApplyError("bad-download", "已下载产物的 SHA-256 与清单不一致")


def _directory_writable(directory: Path) -> bool:
    """真的写一个临时文件再删掉, 而不是只看 `os.access`。

    `os.access` 在 root 下、ACL、只读挂载与 network share 上都会给出乐观答案;
    而这里要回答的是"helper 等父进程退出后能不能把文件换进来"。
    """
    try:
        directory.mkdir(parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(prefix=".litearm-update-", dir=str(directory))
        os.close(fd)
        os.unlink(name)
        return True
    except OSError:
        return False


def _child_env(extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    """给 helper / 新版本进程的干净环境。见 `_PYI_ENV_VARS` 的说明。"""
    env = dict(os.environ)
    for name in _PYI_ENV_VARS:
        env.pop(name, None)
    env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    if extra:
        env.update(extra)
    return env


def _popen_detached(command: Sequence[str],
                    extra_env: Optional[Dict[str, str]] = None) -> subprocess.Popen:
    """启动一个不随父进程退出而死的子进程。

    Windows 必须带 `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP`: 父进程退出后
    子进程要继续跑, 而且不能继承父进程的控制台/进程组。POSIX 用
    `start_new_session=True` 达到同样效果。
    """
    kwargs: Dict[str, Any] = {
        "env": _child_env(extra_env),
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if os.name == "nt":
        kwargs["creationflags"] = (
            getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
    else:
        kwargs["start_new_session"] = True
    return subprocess.Popen(list(command), **kwargs)


def _process_alive(pid: int) -> bool:
    """父进程还在不在。helper 必须等它退出, 否则 Windows 替换不了正在运行的镜像。"""
    if pid <= 0:
        return False
    if os.name == "nt":  # pragma: no cover - 由 Windows 发布产物覆盖, CI 是 Linux
        import ctypes

        synchronize = 0x00100000
        wait_timeout = 0x00000102
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        kernel32.WaitForSingleObject.restype = ctypes.c_ulong
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        handle = kernel32.OpenProcess(synchronize, False, int(pid))
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) == wait_timeout
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        # 进程存在, 只是不是我们能发信号的用户 (helper 与父进程通常同用户)。
        return True
    return True


def _wait_for_parent_exit(parent_pid: int, timeout: float) -> bool:
    if parent_pid <= 0:
        return True
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _process_alive(parent_pid):
            return True
        time.sleep(HELPER_POLL_S)
    return False


def mark_startup_healthy() -> None:
    """新进程启动完成后给 helper 留一个标记。

    只在 `LITEARM_STUDIO_UPDATE_HEALTH_FILE` 存在时做事 —— 普通启动与源码运行
    完全不受影响。标记里带 PID 与版本, 出问题时能看到是哪一个进程写的。
    """
    value = os.environ.get(UPDATE_HEALTH_ENV, "").strip()
    if not value:
        return
    path = Path(value)
    from . import __version__ as daemon_version  # noqa: PLC0415 - 避免 import 环
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({
            "pid": os.getpid(),
            "version": daemon_version,
            "time": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }, ensure_ascii=False) + "\n", encoding="utf-8")
    except OSError:
        log.warning("无法写入更新健康标记 %s", path, exc_info=True)


def _wait_for_health(health: Optional[Path], process: Any,
                     timeout: float = HEALTH_WAIT_S) -> str:
    """等新进程写健康标记; 返回 `healthy` / `dead` / `timeout`。

    `dead` 才是回滚信号: 新进程没走过启动阶段就退出了。一个还活着但慢的进程不该
    被旧版本覆盖 —— 那会把"启动慢"变成"更新永远失败"。
    """
    if health is None:
        return "healthy"
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if health.exists():
            return "healthy"
        if process is not None and hasattr(process, "poll"):
            if process.poll() is not None:
                return "dead"
        time.sleep(HEALTH_POLL_S)
    return "timeout"


def _helper_log_path(fallback_dir: Path) -> Optional[Path]:
    """helper 日志放在固定的 state 目录, 而不是会被删掉的 helper 临时目录。

    临时目录在 helper 结束后就删了; 把日志留在里面等于"失败原因和目录一起消失"。
    拿不到 state 目录时退回临时目录 (至少这次失败还有记录)。
    """
    try:
        directory = obs.default_log_dir()
        directory.mkdir(parents=True, exist_ok=True)
        return directory / "update-helper.log"
    except (OSError, RuntimeError):  # pragma: no cover - 只读/无法解析 HOME
        return fallback_dir / "apply.log"


def _helper_log(path: Optional[Path], message: str) -> None:
    """helper 是 GUI 子系统的产物里没有控制台 —— 失败必须留下一个能读的落点。"""
    if path is None:
        return
    try:
        with path.open("a", encoding="utf-8") as handle:
            stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
            handle.write(f"{stamp} {message}\n")
    except OSError:
        pass


@dataclass(frozen=True)
class HelperPlan:
    """`--apply-update` 那一侧要执行的动作。见 `docs/OTA.md` §3.3。"""

    mode: str
    parent_pid: int
    launch: Tuple[str, ...]
    source: Optional[Path] = None
    target: Optional[Path] = None
    sha256: Optional[str] = None
    size: Optional[int] = None
    log: Optional[Path] = None
    #: 新进程的健康标记路径; `None` = 这个 helper 不等待新进程。
    health: Optional[Path] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "schema": HELPER_SCHEMA,
            "mode": self.mode,
            "parentPid": self.parent_pid,
            "launch": list(self.launch),
            "source": None if self.source is None else str(self.source),
            "target": None if self.target is None else str(self.target),
            "sha256": self.sha256,
            "size": self.size,
            "log": None if self.log is None else str(self.log),
            "health": None if self.health is None else str(self.health),
        }


def _absolute_path(value: Any, field: str) -> Path:
    if not isinstance(value, str) or not value:
        raise ApplyError("bad-helper-config", f"helper 配置的 {field} 缺失")
    path = Path(value)
    if not path.is_absolute():
        raise ApplyError("bad-helper-config", f"helper 配置的 {field} 必须是绝对路径")
    return path


def _parse_helper_plan(doc: Any) -> HelperPlan:
    if not isinstance(doc, dict):
        raise ApplyError("bad-helper-config", "helper 配置的顶层不是 JSON 对象")
    if doc.get("schema") != HELPER_SCHEMA:
        raise ApplyError("bad-helper-config",
                         f"helper 配置的 schema 不是 {HELPER_SCHEMA}")
    mode = doc.get("mode")
    if mode not in ("replace", "restart"):
        raise ApplyError("bad-helper-config", f"helper 配置的 mode 不合法: {mode!r}")
    parent_pid = doc.get("parentPid")
    if isinstance(parent_pid, bool) or not isinstance(parent_pid, int) or parent_pid < 0:
        raise ApplyError("bad-helper-config", "helper 配置的 parentPid 不合法")
    raw_launch = doc.get("launch")
    if (not isinstance(raw_launch, list) or not raw_launch
            or not all(isinstance(part, str) and part for part in raw_launch)):
        raise ApplyError("bad-helper-config", "helper 配置的 launch 不合法")
    source = target = None
    sha256 = None
    size = None
    if mode == "replace":
        source = _absolute_path(doc.get("source"), "source")
        target = _absolute_path(doc.get("target"), "target")
        sha256 = doc.get("sha256")
        if not isinstance(sha256, str) or not _SHA256_RE.fullmatch(sha256):
            raise ApplyError("bad-helper-config", "helper 配置的 sha256 不合法")
        size = doc.get("size")
        if isinstance(size, bool) or not isinstance(size, int) or not 0 < size <= MAX_ASSET_BYTES:
            raise ApplyError("bad-helper-config", "helper 配置的 size 不合法")
    log = doc.get("log")
    health = doc.get("health")
    return HelperPlan(
        mode=mode,
        parent_pid=parent_pid,
        launch=tuple(raw_launch),
        source=source,
        target=target,
        sha256=sha256,
        size=size,
        log=_absolute_path(log, "log") if isinstance(log, str) and log else None,
        health=(_absolute_path(health, "health")
                if isinstance(health, str) and health else None),
    )


def _write_helper_plan(path: Path, plan: HelperPlan) -> None:
    """配置文件只给当前用户读写; 它决定 helper 替换哪个文件。"""
    data = json.dumps(plan.to_dict(), ensure_ascii=False, indent=2).encode("utf-8")
    if len(data) > 64 * 1024:  # pragma: no cover - 我们的配置远小于此
        raise ApplyError("bad-helper-config", "helper 配置过大")
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    if hasattr(os, "O_BINARY"):  # pragma: no cover - Windows
        flags |= os.O_BINARY
    fd = os.open(str(path), flags, 0o600)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)


def _read_helper_plan(path: Path) -> HelperPlan:
    try:
        raw = path.read_bytes()
    except OSError:
        raise ApplyError("bad-helper-config", f"读不到 helper 配置: {path}") from None
    if len(raw) > 64 * 1024:
        raise ApplyError("bad-helper-config", "helper 配置过大")
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise ApplyError("bad-helper-config", "helper 配置不是合法的 UTF-8 JSON") from None
    return _parse_helper_plan(doc)


def _sweep_stale_temp_dirs(max_age_s: float = STALE_TMP_AGE_S) -> None:
    """删掉上一次更新崩溃/失败留下的 helper 副本与 `.deb` 下载目录。

    helper 成功后自己会清理; 但 Windows 不能删除正在运行的映像, 进程被杀也留得下
    目录。这里只碰本模块自己的两个前缀, 且只删超过 `max_age_s` 的目录 —— 正在跑的
    helper 或下载目录都很年轻, 不会被误伤。
    """
    root = Path(tempfile.gettempdir())
    cutoff = time.time() - max_age_s
    try:
        entries = list(root.iterdir())
    except OSError:  # pragma: no cover - 临时目录读不了时没必要让更新失败
        return
    for entry in entries:
        if not (entry.name.startswith(HELPER_TMP_PREFIX)
                or entry.name.startswith(UPDATE_TMP_PREFIX)):
            continue
        try:
            if not entry.is_dir() or entry.stat().st_mtime > cutoff:
                continue
        except OSError:  # pragma: no cover - 目录在扫描时消失
            continue
        shutil.rmtree(entry, ignore_errors=True)


def _cleanup_helper_dir(config_path: Path) -> None:
    """删掉 helper 自己的临时目录。

    只认 `_prepare_helper_copy` 造出来的前缀: helper 配置由父进程写成, 删除任意
    `config_path.parent` 会变成"配置指向哪里就删哪里"。Windows 上正在运行的
    exe 删不掉, `rmtree` 会留下它; 下一次更新前的扫描负责收尾。
    """
    directory = config_path.parent
    if not directory.name.startswith(HELPER_TMP_PREFIX):
        return
    if os.name == "nt":
        # 正在运行的 exe 与已加载的 DLL 会锁住文件; 部分删除反而可能在解释器
        # 收尾时拆掉它还要用的运行时。留给下一次更新前的过期扫描。
        return
    shutil.rmtree(directory, ignore_errors=True)


def _prepare_helper_copy(executable: Path) -> Tuple[Path, Path]:
    """把**当前正在运行的可执行文件**复制到临时目录, 返回 (副本, 临时目录)。

    Windows 不能替换一个正在运行的镜像, 所以 helper 也不能从目标文件自己启动;
    它必须是一份副本。PyInstaller 的 onedir 形态还要连 `_internal` 一起复制,
    只复制那个入口文件会让副本一启动就找不到自己的运行时。
    """
    executable = executable.resolve()
    if not executable.is_file():
        raise ApplyError("helper-failed", f"找不到当前可执行文件: {executable}")
    _sweep_stale_temp_dirs()
    temp_dir = Path(tempfile.mkdtemp(prefix=HELPER_TMP_PREFIX))
    try:
        copy = temp_dir / executable.name
        shutil.copy2(executable, copy)
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            bundle = Path(meipass).resolve()
            # onedir: `_MEIPASS` 就是可执行文件旁边的 `_internal/`。onefile 的
            # `_MEIPASS` 在系统临时目录里, 与可执行文件无关, 只需要复制那一个文件。
            # ⚠ 名字也要对: 用户完全可能把单文件产物放在 `/tmp` 里跑, 那时
            #   `_MEIxxxx` 的父目录恰好也是 `executable.parent`。
            if (bundle.name == "_internal" and bundle.is_dir()
                    and bundle.parent == executable.parent):
                shutil.copytree(bundle, temp_dir / bundle.name, dirs_exist_ok=True)
        if os.name != "nt":
            os.chmod(copy, stat.S_IMODE(executable.stat().st_mode))
        return copy, temp_dir
    except Exception as exc:
        shutil.rmtree(temp_dir, ignore_errors=True)
        if isinstance(exc, ApplyError):
            raise
        raise ApplyError("helper-failed", f"无法准备更新 helper: {exc}") from exc


def _replace_with_retry(source: Path, target: Path, *,
                        attempts: int = 10, delay: float = 0.3) -> None:
    """Windows 上杀毒软件/索引器可能短暂占着文件; 重试一小段时间再放弃。"""
    last: Optional[OSError] = None
    for index in range(attempts):
        try:
            os.replace(source, target)
            return
        except OSError as exc:
            last = exc
            if index + 1 < attempts:
                time.sleep(delay)
    raise ApplyError("replace-failed", f"无法替换 {target}: {last}")


def _call_launcher(launcher: Callable[..., Any], command: Sequence[str],
                   extra_env: Optional[Dict[str, str]]) -> Any:
    """调用注入的/默认的启动函数。测试里的记录器只收命令, 不接受环境。"""
    if extra_env is None:
        return launcher(command)
    try:
        return launcher(command, extra_env)
    except TypeError:
        return launcher(command)


def run_apply_helper(config_path: Path, *,
                     spawn: Optional[Callable[..., Any]] = None,
                     wait_timeout: float = HELPER_WAIT_S,
                     health_timeout: float = HEALTH_WAIT_S) -> int:
    """`--apply-update` 的实现。**只做一件小事** —— 等父进程退出, 然后替换/重启。

    它不 import 会话、窗口或 HTTP: 父进程已经把要做的决定写进了配置, helper 只负责
    在正确的时刻执行。返回码只用于父进程/日志; 正常路径上没有人等它。

    便携版替换后会等新进程写健康标记 (见 `mark_startup_healthy`): 新进程在启动阶段
    就退出时, 把 `<target>.old` 换回来并重新启动旧版本。超时但进程还活着不动手 ——
    那是"慢", 不是"坏"。
    """
    try:
        plan = _read_helper_plan(config_path)
    except ApplyError as exc:
        _helper_log(None, f"helper 配置读取失败: {exc}")
        _cleanup_helper_dir(config_path)
        return 2
    log_path = plan.log
    _helper_log(log_path, f"helper 启动 (mode={plan.mode}, parent={plan.parent_pid})")
    if not _wait_for_parent_exit(plan.parent_pid, wait_timeout):
        _helper_log(log_path, "等待父进程退出超时, 放弃这次安装")
        _cleanup_helper_dir(config_path)
        return 2

    launcher = spawn if spawn is not None else _popen_detached
    backup: Optional[Path] = None
    try:
        if plan.mode == "replace":
            assert plan.source is not None and plan.target is not None
            assert plan.sha256 is not None and plan.size is not None
            _helper_log(log_path, f"校验 {plan.source}")
            _verify_downloaded_file(plan.source, sha256=plan.sha256, size=plan.size)
            target = plan.target
            # 保留旧文件直到新进程报告健康。它也是一条手工回滚路径:
            # `litearm-studio-daemon.old` 就在目标旁边。
            backup = target.with_name(target.name + ".old")
            try:
                backup.unlink()
            except OSError:
                pass
            if target.exists():
                os.replace(target, backup)
            if os.name != "nt":
                mode = (stat.S_IMODE(backup.stat().st_mode)
                        if backup.exists() else 0o755)
                os.chmod(plan.source, mode)
            try:
                _replace_with_retry(plan.source, target)
            except ApplyError:
                if backup.exists():
                    os.replace(backup, target)
                raise
            _helper_log(log_path, f"已替换 {target} (旧文件: {backup.name})")

            health = plan.health
            if health is not None:
                try:
                    health.unlink()
                except OSError:
                    pass
            extra_env = ({UPDATE_HEALTH_ENV: str(health)}
                         if health is not None else None)
            process = _call_launcher(launcher, plan.launch, extra_env)
            _helper_log(log_path, f"已启动: {' '.join(plan.launch)}")
            outcome = _wait_for_health(health, process, health_timeout)
            if outcome == "dead":
                _helper_log(log_path, "新版本在报告健康前退出, 回滚到旧版本")
                if not backup.exists():
                    _helper_log(log_path, "找不到旧版本备份, 无法自动回滚")
                    return 5
                try:
                    _replace_with_retry(backup, target)
                    _call_launcher(launcher, plan.launch, None)
                except Exception as exc:  # noqa: BLE001 - helper 必须留下原因
                    _helper_log(log_path, f"回滚失败: {type(exc).__name__}: {exc}")
                    return 6
                _helper_log(log_path, "已回滚并重新启动旧版本")
                return 5
            if outcome == "timeout":
                _helper_log(log_path, "新版本未在时限内报告健康, 但进程仍在运行; 保留新版本")
                return 0
            if health is not None:
                try:
                    health.unlink()
                except OSError:
                    pass
            return 0

        _call_launcher(launcher, plan.launch, None)
        _helper_log(log_path, f"已启动: {' '.join(plan.launch)}")
        return 0
    except ApplyError as exc:
        _helper_log(log_path, f"安装失败 ({exc.reason}): {exc}")
        _relaunch_after_helper_failure(launcher, plan, log_path, backup)
        return 3
    except Exception as exc:  # noqa: BLE001 - helper 的异常必须落盘, 不能消失
        _helper_log(log_path, f" helper 异常: {type(exc).__name__}: {exc}")
        _relaunch_after_helper_failure(launcher, plan, log_path, backup)
        return 4
    finally:
        # helper 副本可能有几百 MB (onedir 的 `_internal/`)。日志已经写在固定的
        # state 目录里, 这里删掉整个临时目录; Windows 删不掉正在运行的 exe,
        # `_sweep_stale_temp_dirs` 会在下一次更新时收尾。
        _cleanup_helper_dir(config_path)


def _relaunch_after_helper_failure(launcher: Callable[..., Any], plan: HelperPlan,
                                   log_path: Optional[Path],
                                   backup: Optional[Path]) -> None:
    """父进程已经退出时, 失败路径必须把**某个**版本重新拉起来。

    父进程在拉起 helper 后很快就退出; 此后校验失败、替换失败、helper 自身异常,
    都没有界面能把原因告诉操作员。只留一行 apply.log 的代价是"窗口凭空消失"。
    所以这里先尽量把 `.old` 换回来, 再启动目标 (旧版本); 替换没发生时目标本来
    就是旧版本, 直接启动即可。

    这条兜底与"新进程在健康标记前退出"的回滚是互补的: 那条路径自己会重启旧版本
    并返回 5, 不会走到这里。
    """
    target = plan.target if plan.mode == "replace" else None
    if backup is not None and backup.exists() and target is not None:
        try:
            _replace_with_retry(backup, target)
            _helper_log(log_path, f"安装失败, 已恢复旧版本 {target}")
        except Exception as exc:  # noqa: BLE001 - 兜底失败只能落盘
            _helper_log(log_path,
                        f"安装失败后恢复旧版本也失败: {type(exc).__name__}: {exc}")
    if target is not None and not target.exists():
        _helper_log(log_path, "安装失败后找不到可重启的目标, 放弃自动重启")
        return
    try:
        _call_launcher(launcher, plan.launch, None)
        _helper_log(log_path, f"安装失败, 已重新启动: {' '.join(plan.launch)}")
    except Exception as exc:  # noqa: BLE001 - 兜底失败只能落盘
        _helper_log(log_path,
                    f"安装失败后自动重启也失败: {type(exc).__name__}: {exc}")


def _run_command(command: Sequence[str], *, timeout: float,
                 env: Optional[Dict[str, str]] = None) -> subprocess.CompletedProcess:
    """所有外部命令的唯一入口 —— 单测替换这里, 不必真的调用 pkexec。"""
    return subprocess.run(list(command), capture_output=True, text=True,
                          timeout=timeout, env=env, check=False)


def _command_detail(proc: subprocess.CompletedProcess) -> str:
    output = (proc.stderr or proc.stdout or "").strip()
    if not output:
        return f"退出码 {proc.returncode}"
    lines = output.splitlines()
    return "\n".join(lines[-8:])


def _assert_deb_identity(deb: Path, *, expected_version: str) -> None:
    """确认清单指向的 `.deb` 确实是我们的包, 且版本就是清单声明的那个。

    这挡的是"清单指向了错误的产物"——比如镜像把旧包放到新文件名下。只验哈希不够:
    哈希能证明字节没变, 不能证明这些字节属于哪个包。
    """
    dpkg_deb = shutil.which("dpkg-deb")
    if not dpkg_deb:
        raise ApplyError("install-failed", "找不到 dpkg-deb, 无法校验安装包")
    try:
        proc = _run_command(
            [dpkg_deb, "-f", str(deb), "Package", "Version"], timeout=30.0)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ApplyError("install-failed", f"无法读取安装包信息: {exc}") from exc
    if proc.returncode != 0:
        raise ApplyError("install-failed", "dpkg-deb 读不出安装包信息",
                         detail=_command_detail(proc))
    fields: Dict[str, str] = {}
    for line in (proc.stdout or "").splitlines():
        name, sep, value = line.partition(":")
        if sep:
            fields[name.strip().lower()] = value.strip()
    if fields.get("package") != DEB_PACKAGE:
        raise ApplyError(
            "bad-package",
            f"安装包不是 {DEB_PACKAGE} (实为 {fields.get('package')!r})")
    if fields.get("version") != expected_version:
        raise ApplyError(
            "bad-package",
            f"安装包版本 {fields.get('version')!r} 与清单的 {expected_version!r} 不一致")


#: 可以参与提权安装的系统目录。**绝不从 `PATH` 取路径**: daemon 通常由桌面会话
#: 启动, `PATH` 前面可能有 `~/.local/bin`; 把那里的同名程序嵌进 root 脚本, 等于
#: 在操作员输入管理员密码后把 root 执行权交出去。
_TRUSTED_BIN_DIRS = (Path("/usr/bin"), Path("/bin"), Path("/usr/sbin"),
                     Path("/sbin"), Path("/usr/local/bin"),
                     Path("/usr/local/sbin"))


def _trusted_executable(name: str) -> Optional[str]:
    """在固定系统目录里找一个 root 拥有、非 group/other 可写的可执行文件。

    判定的是 `resolve()` 之后的真实文件与它的父目录: 符号链接本身也要落在受信
    位置, 否则 `~/.local/bin/sha256sum -> /usr/bin/sha256sum` 这类写法会把
    "受信路径"又变成用户可写目录。
    """
    for directory in _TRUSTED_BIN_DIRS:
        try:
            resolved = (directory / name).resolve(strict=True)
            info = resolved.stat()
            parent = resolved.parent.stat()
        except (OSError, RuntimeError):
            continue
        if (not stat.S_ISREG(info.st_mode)
                or info.st_uid != 0
                or info.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
                or not os.access(resolved, os.X_OK)):
            continue
        if (parent.st_uid != 0
                or parent.st_mode & (stat.S_IWGRP | stat.S_IWOTH)):
            continue
        return str(resolved)
    return None


#: 由 pkexec 以 root 身份执行的安装脚本。
#:
#: 为什么不能直接 `pkexec apt-get install <用户可写的路径>`: 用户态校验与 pkexec
#: 之间隔着一个认证对话框, 期间同一用户的任何进程都能把文件换掉; 操作员为一次
#: "正常更新"输入密码, root 却安装了一个被换过的包。root 侧先把文件复制到仅 root
#: 可写的目录, 再对**副本**重算 SHA-256, 最后只安装这份副本 —— 换文件的窗口就关掉了。
#:
#: 位置参数: $1 = 下载的 .deb, $2 = 清单里的 SHA-256。
#: 退出码 43 = 副本哈希不匹配 (与 pkexec 自己的 125/126/127 区分开)。
_DEB_ROOT_INSTALL_SCRIPT = r"""set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT HUP INT TERM
chmod 0755 "$work"
cp -- "$1" "$work/package.deb"
chmod 0644 "$work/package.deb"
got=$(@SHA256SUM@ -- "$work/package.deb")
got=${got%% *}
if [ "$got" != "$2" ]; then
    echo "update package checksum mismatch: $got" >&2
    exit 43
fi
DEBIAN_FRONTEND=noninteractive APT_LISTCHANGES_FRONTEND=none @APT_GET@ install -y "$work/package.deb"
"""


def _install_deb_with_pkexec(deb: Path, *, sha256: str) -> None:
    """用包管理器安装下载的 `.deb`; 认证失败与安装失败必须能区分开。

    `sha256` 会交给 root 侧脚本重新校验 —— 用户态已经验过一次, 但那与 pkexec
    之间隔着一个认证对话框, 不能作为提权后安装的信任依据。
    """
    if not _SHA256_RE.fullmatch(sha256):
        raise ApplyError("bad-manifest", "清单给出的 sha256 不合法")
    pkexec = _trusted_executable("pkexec")
    apt_get = (str(APT_GET) if APT_GET.is_file()
               else (_trusted_executable("apt-get") or ""))
    # 界面会把这条命令原样展示给操作员"复制执行"。没有 pkexec (或以 127 失败) 时,
    # 不能再给一条普通用户跑不了的命令: 加 sudo, 并给路径加引用。
    manual = f"sudo apt-get install -y {shlex.quote(str(deb))}"
    if not pkexec or not apt_get:
        raise ApplyError(
            "needs-privilege",
            "找不到 pkexec / apt-get, 需要手动安装下载好的 .deb",
            command=manual)
    sha256sum = _trusted_executable("sha256sum")
    if not sha256sum:
        raise ApplyError(
            "install-failed", "找不到受信任的 sha256sum, 无法在提权后校验安装包",
            command=manual)
    shell = _trusted_executable("sh")
    if not shell:
        raise ApplyError(
            "install-failed", "找不到受信任的 sh, 无法执行提权安装",
            command=manual)
    script = (_DEB_ROOT_INSTALL_SCRIPT
              .replace("@SHA256SUM@", shlex.quote(sha256sum))
              .replace("@APT_GET@", shlex.quote(apt_get)))
    command = [pkexec, shell, "-c", script, "litearm-update-deb",
               str(deb), sha256]
    env = dict(os.environ)
    env["DEBIAN_FRONTEND"] = "noninteractive"
    env["APT_LISTCHANGES_FRONTEND"] = "none"
    try:
        proc = _run_command(command, timeout=900.0, env=env)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ApplyError("pkexec-error", f"无法启动 pkexec: {exc}",
                         command=manual) from exc
    if proc.returncode == 0:
        return
    if proc.returncode == 43:
        raise ApplyError(
            "bad-download", "安装包在提权后校验失败, 已拒绝安装",
            detail=_command_detail(proc), command=manual)
    if proc.returncode == 126:
        raise ApplyError("auth-cancelled", "操作员取消了解锁对话框",
                         command=manual)
    if proc.returncode == 127:
        # 没有 polkit agent: 再跑一次 pkexec 还是同样的失败, 给 sudo。
        raise ApplyError("needs-privilege",
                         "这台机器没有可用的 polkit 认证代理",
                         detail=_command_detail(proc), command=manual)
    if proc.returncode == 125:
        raise ApplyError("pkexec-error", "pkexec 本身出错",
                         detail=_command_detail(proc), command=manual)
    raise ApplyError("install-failed", "apt-get 安装失败",
                     detail=_command_detail(proc), command=manual)


class Updater:
    """更新检查的状态机。一个进程一个实例, 由 `server.create_app` 持有。

    ⚠ 状态只在**锁内**改、在**锁内**读。检查跑在后台线程上, 而 `/api/update` 从
    uvicorn 的线程池里读; 没有这把锁, 界面会读到一半旧一半新的字典。
    """

    def __init__(self, *, current_version: str, base_url: str, distribution: str,
                 platform: Optional[str], enabled: bool,
                 disabled_reason: Optional[str] = None,
                 fetch: Optional[Fetch] = None,
                 allow_insecure: bool = False,
                 now: Optional[Clock] = None,
                 executable: Optional[str] = None,
                 asset_fetcher: Optional[AssetFetcher] = None,
                 public_key: Optional[UpdatePublicKey] = None) -> None:
        self.current_text = str(current_version)
        try:
            self.current: Optional[Version] = parse_version(self.current_text)
        except ValueError:
            self.current = None
        self.distribution = distribution
        self.platform = platform
        self.enabled = bool(enabled)
        self.disabled_reason = None if enabled else (disabled_reason or "disabled")
        self._base_url = (str(base_url or "").strip().rstrip("/") + "/"
                          if str(base_url or "").strip() else "")
        self._kind = "deb" if distribution == "deb" else "exe"
        self._allow_insecure = bool(allow_insecure)
        #: 便携版要替换的文件。生产就是 `sys.executable`; 单测用临时文件注入。
        self._executable = (Path(executable).resolve() if executable
                            else Path(sys.executable).resolve())
        self._fetch: Fetch = fetch or (
            lambda url, timeout: _http_get(url, timeout,
                                           allow_insecure=self._allow_insecure))
        self._asset_fetcher: Optional[AssetFetcher] = asset_fetcher
        #: 构建期注入的验签公钥; `None` = 这个构建不要求签名 (兼容旧构建)。
        self._public_key = public_key
        self._now: Clock = now or (lambda: datetime.now(timezone.utc))
        if self.enabled and (self.current is None or not self.platform or not self._base_url):
            raise ValueError("启用更新检查需要合法的当前版本、平台键和 base URL")

        self._lock = threading.Lock()
        self._status = "idle" if self.enabled else "disabled"
        self._latest: Optional[Dict[str, Any]] = None
        self._manifest: Optional[Manifest] = None
        #: 当前版本是否低于**最后一次成功取到的**清单的 `minimumVersion`。
        #: 检查失败 (离线/限流/404) 不清掉它 —— 一次网络抖动不该让"必须先更新"
        #: 的命令闸门失效; 只在一次成功检查给出新结论时改写。
        self._required = False
        self._error: Optional[Dict[str, str]] = None
        self._last_checked: Optional[str] = None
        self._checking = False
        self._stopped = False
        #: 下载进度与落点。`download` 是给页面的快照, `_download_path` 只在
        #: 校验通过后才有值 —— 页面据此决定能不能显示"现在安装"。
        self._download: Optional[Dict[str, Any]] = None
        self._download_path: Optional[Path] = None
        self._download_target: Optional[Path] = None
        self._download_dir: Optional[Path] = None
        self._download_cancel = threading.Event()
        self._download_thread: Optional[threading.Thread] = None
        self._downloading = False
        #: 安装失败与检查失败分开: 安装失败后下载物仍然可用, 页面要能重试。
        self._apply_error: Optional[Dict[str, Any]] = None
        self._applying = False
        self._apply_thread: Optional[threading.Thread] = None
        #: 便携版的目录可写性。在发现新版本/开始下载时探测一次, 页面在点"安装"
        #: 之前就能看到"这个位置不能写"。`None` = 不适用 (`.deb`) 或尚未探测。
        self._target_writable: Optional[bool] = None

    # ------------------------------------------------------------------ 状态读取

    def state(self) -> Dict[str, Any]:
        """给 `/api/update` 与测试的快照。"""
        with self._lock:
            latest = dict(self._latest) if self._latest is not None else None
            download = dict(self._download) if self._download is not None else None
            apply_error = (dict(self._apply_error)
                           if self._apply_error is not None else None)
            install = ({"path": str(self._download_path)}
                       if self._download_path is not None
                       and self._status in ("ready", "applying") else None)
            return {
                "enabled": self.enabled,
                "reason": self.disabled_reason,
                "current": self.current_text,
                "distribution": self.distribution,
                "platform": self.platform,
                "status": self._status,
                "lastCheckedAt": self._last_checked,
                "latest": latest,
                "required": bool(self._required),
                "error": dict(self._error) if self._error is not None else None,
                "download": download,
                "install": install,
                "applyError": apply_error,
                "targetWritable": self._target_writable,
                # `True` = 这个构建要求清单带有效签名。页面可以据此显示"已签名"。
                "signatureRequired": self._public_key is not None,
            }

    def _probe_target_writable(self) -> Optional[bool]:
        """便携版才需要探测目标目录; `.deb` 交给 dpkg, 这里回答 `None`。"""
        if self.distribution == "deb":
            return None
        return _directory_writable(self._executable.parent)

    def required(self) -> bool:
        """当前版本低于**最后一次成功检查**得到的 `minimumVersion` 时为真。

        失败检查不清这个标志: 否则断网、镜像 404 或用户点一次 Check now 失败,
        `enable`/`movej` 这类命令就会重新放行。
        """
        with self._lock:
            return bool(self._required)

    def applying(self) -> bool:
        """安装是否已经开始 —— 命令准入要问它, 免得运动被重启切断。

        包含两段: `_applying` 覆盖安装线程预检与启动 helper 的短暂窗口; 状态
        `applying` 覆盖安装已提交、进程等待重启的窗口 (`.deb` 的 apt-get 可能开着
        几分钟)。预检失败会把状态退回 `available`/`ready` 并复位 `_applying`,
        命令随之恢复。
        """
        with self._lock:
            return bool(self._applying or self._status == "applying")

    def download_path(self) -> Optional[Path]:
        """已校验产物的落点 —— 单测与 `apply` 内部用。"""
        with self._lock:
            return self._download_path

    def refuse_apply(self, reason: str, message: str, *,
                     detail: Optional[str] = None,
                     command: Optional[str] = None) -> None:
        """服务层拒绝安装时把原因记进状态, 让页面拿到的是可解释的短码。"""
        with self._lock:
            self._apply_error = {"reason": reason, "message": message,
                                 "detail": detail, "command": command}

    # ------------------------------------------------------------------ 检查

    def start(self) -> None:
        """守护进程启动时调用 —— 只发起一次检查, 不阻塞启动路径。"""
        self.check_async()

    def stop(self) -> None:
        """进程收尾。已经在途的请求由它自己的 5s 超时结束; 不再发起新的。"""
        with self._lock:
            self._stopped = True

    def check_async(self) -> bool:
        """在后台发起一次检查; 已有检查在跑或已停止时返回 `False`。

        ⚠ 正在下载 / 已有下载物 / 正在安装时**不**发起检查: 一次检查会把清单换成
        另一版, 而页面手里那个已校验的产物属于旧清单。让操作员先取消下载或装完。
        """
        if not self.enabled:
            return False
        with self._lock:
            if (self._checking or self._stopped
                    or self._status in ("downloading", "ready", "applying")):
                return False
            self._checking = True
            # ⚠ 必须在这里就进入 `checking`。`_run_check` 是后台线程, POST 应答
            #   紧接着读快照; 若状态还是旧值, 前端就不会开始轮询 (它只在
            #   checking/downloading/applying 时轮询), 手动检查的结果可能永远不显示。
            self._status = "checking"
        thread = threading.Thread(target=self._run_check, name="litearm-update-check",
                                  daemon=True)
        thread.start()
        return True

    def check(self) -> Dict[str, Any]:
        """同步检查一次 —— 单测用; 生产走 :meth:`check_async`。"""
        if not self.enabled:
            return self.state()
        with self._lock:
            busy = (self._checking
                    or self._status in ("downloading", "ready", "applying"))
            if not busy:
                self._checking = True
        if busy:
            return self.state()
        self._run_check()
        return self.state()

    def _run_check(self) -> None:
        """真正干活的那一次。`_checking` 由调用方置位, 这里负责清掉。"""
        writable = self._probe_target_writable()
        with self._lock:
            self._status = "checking"
            self._error = None
            self._latest = None
            self._manifest = None
            self._apply_error = None
            self._target_writable = writable
        try:
            combined_url, legacy_url = _manifest_urls(self._base_url, self.platform or "")
            try:
                raw = self._fetch(combined_url, MANIFEST_TIMEOUT_S)
            except UpdateError as exc:
                # 旧 release 只有按平台的清单: 合并清单 404 时回退到它。其它错误
                # (离线、限流、清单损坏) 照常上报, 不能悄悄换一个源。
                if exc.reason != "no-manifest":
                    raise
                raw = self._fetch(legacy_url, MANIFEST_TIMEOUT_S)
            manifest = parse_manifest(raw, platform=self.platform or "", kind=self._kind,
                                      allow_insecure=self._allow_insecure,
                                      public_key=self._public_key)
            now = self._now_iso()
            # 每一次**成功**的检查都给出新结论; 失败检查保留上一次的 `_required`
            # (见 `__init__` 的说明)。
            minimum = manifest.minimum_version
            # 强制更新的前提是**清单提供的版本本身满足 minimumVersion**。一份
            # minimum 高于自身版本的清单 (发布配置错误 / 旧工具产出) 不能拿来锁死
            # 运动: 客户端装完这个版本仍然低于 minimum, 而且已经没有可装的更新。
            # 构建期 (`packaging/update_manifest.py`) 会拒绝这种清单; 这里再守一道。
            satisfiable = minimum is None or manifest.version >= minimum
            if minimum is not None and not satisfiable:
                log.warning(
                    "更新清单的 minimumVersion %s 高于清单版本 %s, 忽略强制更新",
                    minimum, manifest.version)
            required = (satisfiable and minimum is not None
                        and self.current is not None
                        and self.current < minimum)
            if self.current is not None and manifest.version > self.current:
                latest = {
                    "version": str(manifest.version),
                    "notesUrl": manifest.notes_url,
                    "size": manifest.size,
                    "kind": manifest.kind,
                    "required": required,
                }
                with self._lock:
                    self._status = "available"
                    self._latest = latest
                    self._manifest = manifest
                    self._required = required
                    self._last_checked = now
                obs.info(
                    obs.UPDATE_AVAILABLE,
                    body=f"发现新版本 {manifest.version} (当前 {self.current_text})",
                    fields={"current": self.current_text, "latest": str(manifest.version),
                            "platform": self.platform or "", "distribution": self.distribution,
                            "required": required})
            else:
                with self._lock:
                    self._status = "up-to-date"
                    self._latest = None
                    self._manifest = None
                    self._required = required
                    self._download = None
                    self._download_path = None
                    self._last_checked = now
                obs.info(
                    obs.UPDATE_CHECK_SUCCEEDED,
                    body=f"已是最新版本 ({self.current_text})",
                    fields={"current": self.current_text,
                            "latest": str(manifest.version),
                            "platform": self.platform or "",
                            "distribution": self.distribution})
        except UpdateError as exc:
            self._fail(exc.reason, str(exc))
        except Exception as exc:  # noqa: BLE001 - 更新检查绝不能让 daemon 崩
            self._fail("internal", f"更新检查异常: {type(exc).__name__}: {exc}")
            log.warning("更新检查异常", exc_info=True)
        finally:
            with self._lock:
                self._checking = False

    # ------------------------------------------------------------------ 下载

    def download_async(self) -> bool:
        """开始下载已发现的新版本; 返回是否真的启动了 (或已经在下载/已就绪)。"""
        outcome = self._begin_download()
        if outcome == "refused":
            return False
        if outcome == "active":
            # ⚠ 已经在下载/已就绪时**不能**再起第二个 worker: 两个线程会同时写
            #   同一个 `.part`, 互相 unlink 对方的文件, 失败路径还会把已经校验好的
            #   `.new` 删掉。见 `_begin_download` 的返回值。
            return True
        thread = threading.Thread(target=self._run_download, name="litearm-update-download",
                                  daemon=True)
        self._download_thread = thread
        thread.start()
        return True

    def download(self) -> Dict[str, Any]:
        """同步下载一次 —— 单测用; 生产走 :meth:`download_async`。"""
        if self._begin_download() == "started":
            self._run_download()
        return self.state()

    def _begin_download(self) -> str:
        """`started` / `active` / `refused`。

        `active` 必须与 `started` 分开: 调用方只在 `started` 时起线程, 否则一次
        重复的 POST 会起第二个下载线程, 并发写同一个临时文件。
        """
        with self._lock:
            if not self.enabled:
                return "refused"
            if self._status in ("downloading", "ready"):
                return "active"
            manifest = self._manifest
            if (manifest is None
                    or self._status not in ("available", "error")):
                return "refused"
            self._download_cancel.clear()
            self._downloading = True
            self._status = "downloading"
            self._error = None
            self._apply_error = None
            self._download = {"received": 0, "total": manifest.size,
                              "percent": 0.0}
            self._download_path = None
        try:
            target = self._download_destination(manifest)
        except UpdateError as exc:
            with self._lock:
                self._downloading = False
            self._download_failed(exc.reason, str(exc))
            return "refused"
        except OSError as exc:
            with self._lock:
                self._downloading = False
            self._download_failed("not-writable", f"无法准备下载目录: {exc}")
            return "refused"
        with self._lock:
            if not self._downloading:      # 期间被取消/停止了
                return "refused"
            self._download_target = target
        return "started"

    def _download_destination(self, manifest: Manifest) -> Path:
        if self.distribution == "deb":
            # pkexec 拉起的 apt-get 由 root 执行; 目录必须对 root/_apt 可读。
            _sweep_stale_temp_dirs()
            directory = Path(tempfile.mkdtemp(prefix=UPDATE_TMP_PREFIX))
            try:
                os.chmod(directory, 0o755)
            except OSError:  # pragma: no cover - 非 POSIX / 特殊文件系统
                pass
            self._download_dir = directory
            return directory / manifest.asset_name
        if not _directory_writable(self._executable.parent):
            raise UpdateError(
                "not-writable",
                f"程序所在目录不可写: {self._executable.parent}")
        return self._executable.with_name(self._executable.name + ".new")

    def _run_download(self) -> None:
        with self._lock:
            manifest = self._manifest
            target = self._download_target
        if manifest is None or target is None:  # pragma: no cover - 构造上不可达
            self._download_failed("not-ready", "下载开始时没有可用的清单")
            return
        try:
            if self._asset_fetcher is not None:
                self._asset_fetcher(manifest.asset_url, target, self._set_progress,
                                    self._download_cancel)
            else:
                _download_asset(
                    manifest.asset_url, target,
                    expected_size=manifest.size,
                    expected_sha256=manifest.sha256,
                    allow_insecure=self._allow_insecure,
                    progress=self._set_progress,
                    cancel=self._download_cancel)
            if not target.is_file() or target.stat().st_size != manifest.size:
                raise UpdateError("bad-size", "下载结束后产物尺寸与清单不一致")
            with self._lock:
                self._status = "ready"
                self._download = {"received": manifest.size,
                                  "total": manifest.size, "percent": 100.0}
                self._download_path = target
                self._download_target = None
            obs.info(
                obs.UPDATE_DOWNLOAD_SUCCEEDED,
                body=f"已下载并校验 {manifest.asset_name} ({manifest.size} B)",
                fields={"current": self.current_text,
                        "latest": str(manifest.version),
                        "platform": self.platform or "",
                        "distribution": self.distribution})
        except DownloadCancelled:
            self._cleanup_partial()
            with self._lock:
                self._status = "available"
                self._download = None
                self._download_path = None
                self._download_target = None
                self._apply_error = None
            obs.info(obs.UPDATE_DOWNLOAD_CANCELLED,
                     body=f"已取消下载 {manifest.version}",
                     fields={"latest": str(manifest.version),
                             "platform": self.platform or ""})
        except UpdateError as exc:
            self._download_failed(exc.reason, str(exc))
        except Exception as exc:  # noqa: BLE001 - 下载线程绝不能把 daemon 带走
            self._download_failed(
                "internal", f"下载异常: {type(exc).__name__}: {exc}")
            log.warning("更新下载异常", exc_info=True)
        finally:
            with self._lock:
                self._downloading = False

    def _set_progress(self, received: int) -> None:
        with self._lock:
            total = self._latest.get("size") if self._latest else 0
            if not total and self._manifest is not None:
                total = self._manifest.size
            percent = round(received * 100.0 / total, 1) if total else 0.0
            self._download = {"received": int(received), "total": int(total or 0),
                              "percent": min(percent, 100.0)}

    def _download_failed(self, reason: str, message: str) -> None:
        self._cleanup_partial()
        with self._lock:
            self._status = "error"
            self._error = {"reason": reason, "message": message}
            self._download = None
            self._download_path = None
            self._download_target = None
        fields = {"current": self.current_text, "platform": self.platform or "",
                  "distribution": self.distribution, "reason": reason}
        obs.warning(obs.UPDATE_DOWNLOAD_FAILED,
                    body=f"更新下载失败 ({reason}): {message}", fields=fields)

    def _cleanup_partial(self) -> None:
        """删掉这次下载的半成品; `.deb` 还带走整个临时目录。"""
        with self._lock:
            target = self._download_target
            directory = self._download_dir
            self._download_dir = None
        if target is not None:
            for path in (target, target.with_name(target.name + ".part")):
                try:
                    path.unlink()
                except OSError:
                    pass
        if directory is not None:
            shutil.rmtree(directory, ignore_errors=True)

    def _cleanup_installed_download(self) -> None:
        """`.deb` 安装成功后删掉下载目录; 便携版的产物由 helper `os.replace` 消费。

        调用时机必须在重启 helper 已经拉起之后: 之前任何一步失败都还要把下载物
        留在 `ready` 给操作员重试。
        """
        with self._lock:
            path = self._download_path
            directory = self._download_dir
            self._download_path = None
            self._download_dir = None
            self._download_target = None
        if path is not None:
            try:
                path.unlink()
            except OSError:
                pass
        if directory is not None:
            shutil.rmtree(directory, ignore_errors=True)

    def cancel_download(self) -> bool:
        """请求取消下载; 只有确实在下载时返回 `True`。"""
        with self._lock:
            if self._status != "downloading" or not self._downloading:
                return False
            self._download_cancel.set()
        return True

    # ------------------------------------------------------------------ 安装

    def apply_async(self, *, on_exit: Optional[Callable[[], None]] = None,
                    precondition: Optional[Callable[
                        [], Optional[Tuple[str, str]]]] = None
                    ) -> Dict[str, Any]:
        """开始安装并重启。成功时状态进入 `applying`, 真正的退出由 `on_exit` 触发。

        拒绝/失败时不会抛异常: 返回 `{"ok": False, "error": 原因码}` 并把原因写进
        状态的 `applyError`, 页面因此总能解释"为什么没装成"。

        `precondition` 在**占住 `_applying` 之后**才被调用, 返回 `(reason, message)`
        表示拒绝。这个顺序是安全闸门的一部分: 服务层读 safety 与命令准入之间不能
        有"已经放行、还没计入在飞"的窗口 (见 `server._update_apply`)。预检拒绝时
        把状态退回 `ready`, 操作员可以处理完再点一次。

        ⚠ 下载物的校验与目录可写性检查都在**安装线程**里做 (`_run_apply`):
        * 对最大 300 MB 的产物做 SHA-256 不能占 uvicorn 的事件循环;
        * `_applying` 由线程的 `finally` 统一复位 —— 预检失败也不会把它永久留在
          `True` (那会让后续安装请求返回 `ok: true` 却什么都不做)。
        """
        with self._lock:
            if self._applying:
                return {"ok": True, "error": None}
            if (self._status != "ready" or self._download_path is None
                    or self._manifest is None):
                self._apply_error = {
                    "reason": "not-ready", "message": "还没有下载好的更新",
                    "detail": None, "command": None}
                return {"ok": False, "error": "not-ready"}
            manifest = self._manifest
            path = self._download_path
            self._applying = True
            self._apply_error = None
            self._status = "applying"
        if precondition is not None:
            try:
                refusal = precondition()
            except Exception:
                self._release_apply()
                raise
            if refusal is not None:
                reason, message = refusal
                self._release_apply(reason=reason, message=message)
                return {"ok": False, "error": reason}
        thread = threading.Thread(target=self._run_apply, args=(manifest, path, on_exit),
                                  name="litearm-update-apply", daemon=True)
        self._apply_thread = thread
        thread.start()
        return {"ok": True, "error": None}

    def _release_apply(self, *, reason: Optional[str] = None,
                       message: Optional[str] = None) -> None:
        """撤销一次尚未启动线程的安装占位。

        只由 `apply_async` 在预检拒绝/异常时调用; 此时安装线程还没有出现, 不存在
        与 `_run_apply` 的 `finally` 竞争。拒绝原因与状态复位在同一把锁里写好,
        页面不会读到"已回到 ready、但 applyError 还是上一轮"的中间态。
        """
        with self._lock:
            self._applying = False
            if self._status == "applying":
                self._status = ("ready" if self._download_path is not None
                                else "available")
            if reason is not None:
                self._apply_error = {"reason": reason, "message": message or reason,
                                     "detail": None, "command": None}

    def _run_apply(self, manifest: Manifest, path: Path,
                   on_exit: Optional[Callable[[], None]]) -> None:
        try:
            _verify_downloaded_file(path, sha256=manifest.sha256, size=manifest.size)
            if self.distribution != "deb":
                if not _directory_writable(self._executable.parent):
                    raise ApplyError(
                        "not-writable",
                        f"程序所在目录不可写: {self._executable.parent}")
                with self._lock:
                    self._target_writable = True
            if self.distribution == "deb":
                self._apply_deb(manifest)
            else:
                self._apply_portable(manifest)
            with self._lock:
                self._status = "applying"
            obs.info(obs.UPDATE_APPLY_STARTED,
                     body=f"正在安装 {manifest.version}, 程序即将重启",
                     fields={"current": self.current_text,
                             "latest": str(manifest.version),
                             "platform": self.platform or "",
                             "distribution": self.distribution})
            if on_exit is not None:
                try:
                    on_exit()
                except Exception:  # noqa: BLE001 - 退出失败不能盖住"已经装好"
                    log.warning("请求退出失败", exc_info=True)
        except ApplyError as exc:
            self._apply_failed(exc)
        except Exception as exc:  # noqa: BLE001 - 安装线程同样不能把 daemon 带走
            self._apply_failed(
                ApplyError("internal", f"安装异常: {type(exc).__name__}: {exc}"))
            log.warning("更新安装异常", exc_info=True)
        finally:
            with self._lock:
                self._applying = False

    def _apply_failed(self, exc: ApplyError) -> None:
        # `not-ready`/`bad-download`/`bad-package` 说明下载物已经不可用。退回
        # `available` 并删掉坏文件, 页面给"重新下载"的入口; 否则操作员会卡在
        # `ready` 里反复点安装, 而 `check`/`download` 都进不去。
        # 其他失败 (not-writable / needs-privilege / ...) 下载物通常还在,
        # 留在 `ready` 供重试。
        unusable = exc.reason in ("not-ready", "bad-download", "bad-package")
        if unusable:
            with self._lock:
                bad_path = self._download_path
            self._cleanup_partial()
            # `_cleanup_partial` 只认 `_download_target`/`_download_dir`;
            # 便携版进入 `ready` 后 `_download_target` 已经是 None, 这里补删
            # 真正落盘的 `<exe>.new`。
            if bad_path is not None:
                try:
                    bad_path.unlink()
                except OSError:
                    pass
        with self._lock:
            self._status = "available" if unusable else "ready"
            if unusable:
                self._download = None
                self._download_path = None
                self._download_target = None
            self._apply_error = exc.as_dict()
        obs.warning(obs.UPDATE_APPLY_FAILED,
                    body=f"更新安装失败 ({exc.reason}): {exc}",
                    fields={"current": self.current_text,
                            "platform": self.platform or "",
                            "distribution": self.distribution,
                            "reason": exc.reason})

    def _apply_portable(self, manifest: Manifest) -> None:
        target = self._executable
        source = self._download_path
        if source is None:  # pragma: no cover - apply_async 已经挡住
            raise ApplyError("not-ready", "没有可安装的产物")
        helper, directory = _prepare_helper_copy(target)
        config_path = directory / "apply.json"
        plan = HelperPlan(
            mode="replace",
            parent_pid=os.getpid(),
            launch=(str(target), *sys.argv[1:]),
            source=source,
            target=target,
            sha256=manifest.sha256,
            size=manifest.size,
            log=_helper_log_path(directory),
            health=directory / "healthy.json",
        )
        _write_helper_plan(config_path, plan)
        try:
            _popen_detached([str(helper), "--apply-update", str(config_path)])
        except OSError as exc:
            raise ApplyError("helper-failed", f"无法启动更新 helper: {exc}") from exc

    def _apply_deb(self, manifest: Manifest) -> None:
        source = self._download_path
        if source is None:  # pragma: no cover - apply_async 已经挡住
            raise ApplyError("not-ready", "没有可安装的产物")
        _verify_downloaded_file(source, sha256=manifest.sha256, size=manifest.size)
        _assert_deb_identity(source, expected_version=str(manifest.version))
        _install_deb_with_pkexec(source, sha256=manifest.sha256)

        # 到这里包已经装好。自动重启失败不该把"已经安装成功"说成安装失败 ——
        # 页面会告诉操作员手动重新打开。
        if not DEB_LAUNCHER.is_file():
            raise ApplyError(
                "restart-failed",
                f"更新已安装, 但找不到启动器 {DEB_LAUNCHER}; 请手动重新打开",
                command=str(DEB_LAUNCHER))
        try:
            helper, directory = _prepare_helper_copy(self._executable)
        except ApplyError as exc:
            raise ApplyError(
                "restart-failed",
                "更新已安装, 但无法准备自动重启; 请手动重新打开",
                detail=str(exc)) from exc
        config_path = directory / "apply.json"
        plan = HelperPlan(
            mode="restart",
            parent_pid=os.getpid(),
            launch=(str(DEB_LAUNCHER), *sys.argv[1:]),
            log=_helper_log_path(directory),
        )
        _write_helper_plan(config_path, plan)
        try:
            _popen_detached([str(helper), "--apply-update", str(config_path)])
        except OSError as exc:
            raise ApplyError(
                "restart-failed",
                "更新已安装, 但无法启动新版本; 请手动重新打开",
                detail=str(exc)) from exc
        # 包已经装好、重启 helper 也已拉起, 下载物不再需要。留着它只会在 `/tmp`
        # (很多机器是 tmpfs) 累积约 22 MB/次。
        self._cleanup_installed_download()

    def _fail(self, reason: str, message: str) -> None:
        with self._lock:
            self._status = "error"
            self._latest = None
            self._manifest = None
            self._download = None
            self._download_path = None
            self._error = {"reason": reason, "message": message}
            self._last_checked = self._now_iso()
        fields = {"current": self.current_text, "platform": self.platform or "",
                  "distribution": self.distribution, "reason": reason}
        if reason in ("no-manifest", "rate-limited", "offline"):
            # 离线、镜像暂时没有这个平台的清单、被限流 —— 都是**预期内**的失败,
            # 不是缺陷。日志里留一条 INFO 就够, 不要用 WARN 制造噪音。
            obs.info(obs.UPDATE_CHECK_FAILED, body=f"更新检查失败 ({reason}): {message}",
                     fields=fields)
        else:
            obs.warning(obs.UPDATE_CHECK_FAILED, body=f"更新检查失败 ({reason}): {message}",
                        fields=fields)

    def _now_iso(self) -> str:
        stamp = self._now()
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone.utc)
        return stamp.astimezone(timezone.utc).isoformat(timespec="seconds").replace(
            "+00:00", "Z")


def build_updater(*, version: str, base_url: Optional[str], disabled: bool = False,
                  allow_insecure: bool = False) -> Updater:
    """按运行形态造一个 :class:`Updater`; 禁用时也返回对象, 只是状态是 `disabled`。

    为什么禁用也返回对象: `/api/update` 无论什么形态都要能答话 —— 设置页需要显示
    "为什么没有检查", 而不是一个 404。原因码区分:
    `disabled` / `no-base-url` / `source` / `unsupported-version` /
    `unsupported-platform`。
    """
    dist = distribution()
    key = platform_key(dist)
    base = str(base_url or "").strip()
    public_key = update_public_key()
    try:
        parse_version(version)
        current_ok = True
    except ValueError:
        current_ok = False

    def _disabled(reason: str) -> Updater:
        return Updater(current_version=version, base_url=base, distribution=dist,
                       platform=key, enabled=False, disabled_reason=reason,
                       allow_insecure=allow_insecure, public_key=public_key)

    if disabled:
        return _disabled("disabled")
    if not base:
        return _disabled("no-base-url")
    if not getattr(sys, "frozen", False):
        return _disabled("source")
    if not current_ok:
        return _disabled("unsupported-version")
    if key is None:
        return _disabled("unsupported-platform")
    return Updater(current_version=version, base_url=base, distribution=dist,
                   platform=key, enabled=True, allow_insecure=allow_insecure,
                   public_key=public_key)


def disabled_updater(*, version: str) -> Updater:
    """给 `create_app` 的兜底: 没有注入更新器时, 也要有一个能答话的 disabled 状态。"""
    dist = distribution()
    return Updater(current_version=version, base_url="", distribution=dist,
                   platform=platform_key(dist), enabled=False,
                   disabled_reason="disabled")
