"""更新检查 —— 启动时拉取发布清单, 判断是否有新版本。

契约见 `docs/OTA.md`。本阶段 (P1) **只做检查和提示**: 下载、校验与安装是后续阶段
的事, 所以这里没有下载线程, 也没有任何会替换可执行文件的代码。这个边界是刻意的:
"发现新版本"与"执行下载来的代码"是两条风险完全不同的路径, 先把前者跑稳。

状态只有一份, 由 :class:`Updater` 持有。HTTP 层 (`server.py`) 只负责把它读出去、
把"现在检查一次"的请求投进来; 检查本身在后台线程里跑, 不占事件循环, 也不挡窗口和
串口会话。

清单地址默认是 GitHub 的 `releases/latest/download/` 路由 (见
:data:`PRODUCTION_UPDATE_BASE_URL`)。**不要**改成 `api.github.com` 的 latest 端点:
未认证 API 每小时每 IP 只有 60 次, 一个 NAT 后面的机群会把它耗尽; 下载路由不消耗
这个额度, 而且同样会跳过 draft 与 prerelease。

这是本包**第二个**出网的模块 (第一个是 `activation`)。请求只有一次匿名 GET: 没有
设备 UID、许可证、联系人、主机名或日志数据。检查失败一律静默 —— 离线不是错误,
界面上不该因此弹任何东西。
"""
from __future__ import annotations

import json
import logging
import os
import platform as platform_module
import re
import ssl
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Optional

from . import obs

log = logging.getLogger("litearm_studio_daemon.updates")

#: 生产清单的 base。GitHub 的 `latest/download` 路由会重定向到最新 release 的产物,
#: 不需要 API 额度, 也不会命中 draft / prerelease。
PRODUCTION_UPDATE_BASE_URL = (
    "https://github.com/nexform-tech/litearm-studio/releases/latest/download/"
)

#: 清单格式的版本。只增不改: 发布分支上的生成器可能比客户机器上的更新器新,
#: 旧客户端必须还能读懂新清单。真要破坏兼容性, 先用 `minimumVersion` 把旧客户端
#: 强制升级过去。
MANIFEST_SCHEMA = 1

#: 拉清单的超时。这是启动路径上的一个后台请求, 短超时比"等它慢慢来"重要。
MANIFEST_TIMEOUT_S = 5.0

#: 清单本身的上限。正常只有几百字节; 超过这个数说明对面不是我们的清单。
MAX_MANIFEST_BYTES = 64 * 1024

#: 单个产物的上限。与发布物的 ~22 MB 相比留足余量, 同时给"清单指向一个巨大的
#: 文件"一个明确的拒绝点。
MAX_ASSET_BYTES = 300 * 1024 * 1024

#: 只允许这三类地址。`http` 只在显式的本地测试开关下放行, 且只对环回地址。
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_ASSET_NAME_MAX = 255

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


def _manifest_url(base_url: str, platform_key_value: str) -> str:
    return f"{base_url.rstrip('/')}/latest-{platform_key_value}.json"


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


def parse_manifest(raw: bytes, *, platform: str, kind: str,
                   allow_insecure: bool = False) -> Manifest:
    """把发布清单的字节解析成 :class:`Manifest`; 任何不合规都抛 :class:`UpdateError`。

    判据全部**显式且严格**: 形状不对就拒绝, 不猜。一份被猜着解析的清单, 最坏的结果
    是让一台能驱动机械臂的机器去下载另一个程序。
    """
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise UpdateError("bad-manifest", "清单不是合法的 UTF-8 JSON") from None
    if not isinstance(doc, dict):
        raise UpdateError("bad-manifest", "清单的顶层不是 JSON 对象")
    if doc.get("schema") != MANIFEST_SCHEMA:
        raise UpdateError(
            "bad-manifest",
            f"清单 schema 为 {doc.get('schema')!r}, 当前更新器只认 {MANIFEST_SCHEMA}")
    if doc.get("platform") != platform:
        raise UpdateError(
            "bad-manifest",
            f"清单是给平台 {doc.get('platform')!r} 的, 本机是 {platform!r}")
    if doc.get("kind") != kind:
        raise UpdateError(
            "bad-manifest",
            f"清单的安装形态是 {doc.get('kind')!r}, 本机是 {kind!r}")

    version = _manifest_version(doc.get("version"))
    minimum = _optional_version(doc.get("minimumVersion"), "minimumVersion")

    notes_url = doc.get("notesUrl")
    if notes_url is not None:
        if not isinstance(notes_url, str) or not _valid_url(notes_url,
                                                            allow_insecure=allow_insecure):
            raise UpdateError("bad-manifest", "清单的 notesUrl 不是合法的 HTTPS 地址")

    asset = doc.get("asset")
    if not isinstance(asset, dict):
        raise UpdateError("bad-manifest", "清单缺少 asset 对象")
    name = asset.get("name")
    if not isinstance(name, str) or not name or len(name) > _ASSET_NAME_MAX:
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
        sha256=sha256.strip().lower(),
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
                 now: Optional[Clock] = None) -> None:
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
        self._fetch: Fetch = fetch or (
            lambda url, timeout: _http_get(url, timeout,
                                           allow_insecure=self._allow_insecure))
        self._now: Clock = now or (lambda: datetime.now(timezone.utc))
        if self.enabled and (self.current is None or not self.platform or not self._base_url):
            raise ValueError("启用更新检查需要合法的当前版本、平台键和 base URL")

        self._lock = threading.Lock()
        self._status = "idle" if self.enabled else "disabled"
        self._latest: Optional[Dict[str, Any]] = None
        self._error: Optional[Dict[str, str]] = None
        self._last_checked: Optional[str] = None
        self._checking = False
        self._stopped = False

    # ------------------------------------------------------------------ 状态读取

    def state(self) -> Dict[str, Any]:
        """给 `/api/update` 与测试的快照。"""
        with self._lock:
            latest = dict(self._latest) if self._latest is not None else None
            return {
                "enabled": self.enabled,
                "reason": self.disabled_reason,
                "current": self.current_text,
                "distribution": self.distribution,
                "platform": self.platform,
                "status": self._status,
                "lastCheckedAt": self._last_checked,
                "latest": latest,
                "required": bool(latest and latest.get("required")),
                "error": dict(self._error) if self._error is not None else None,
            }

    # ------------------------------------------------------------------ 检查

    def start(self) -> None:
        """守护进程启动时调用 —— 只发起一次检查, 不阻塞启动路径。"""
        self.check_async()

    def stop(self) -> None:
        """进程收尾。已经在途的请求由它自己的 5s 超时结束; 不再发起新的。"""
        with self._lock:
            self._stopped = True

    def check_async(self) -> bool:
        """在后台发起一次检查; 已有检查在跑或已停止时返回 `False`。"""
        if not self.enabled:
            return False
        with self._lock:
            if self._checking or self._stopped:
                return False
            self._checking = True
        thread = threading.Thread(target=self._run_check, name="litearm-update-check",
                                  daemon=True)
        thread.start()
        return True

    def check(self) -> Dict[str, Any]:
        """同步检查一次 —— 单测用; 生产走 :meth:`check_async`。"""
        if not self.enabled:
            return self.state()
        with self._lock:
            if self._checking:
                return self.state()
            self._checking = True
        self._run_check()
        return self.state()

    def _run_check(self) -> None:
        """真正干活的那一次。`_checking` 由调用方置位, 这里负责清掉。"""
        with self._lock:
            self._status = "checking"
            self._error = None
            self._latest = None
        try:
            raw = self._fetch(_manifest_url(self._base_url, self.platform or ""),
                              MANIFEST_TIMEOUT_S)
            manifest = parse_manifest(raw, platform=self.platform or "", kind=self._kind,
                                      allow_insecure=self._allow_insecure)
            now = self._now_iso()
            if self.current is not None and manifest.version > self.current:
                required = (manifest.minimum_version is not None
                            and self.current < manifest.minimum_version)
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

    def _fail(self, reason: str, message: str) -> None:
        with self._lock:
            self._status = "error"
            self._latest = None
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
    try:
        parse_version(version)
        current_ok = True
    except ValueError:
        current_ok = False

    def _disabled(reason: str) -> Updater:
        return Updater(current_version=version, base_url=base, distribution=dist,
                       platform=key, enabled=False, disabled_reason=reason,
                       allow_insecure=allow_insecure)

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
                   platform=key, enabled=True, allow_insecure=allow_insecure)


def disabled_updater(*, version: str) -> Updater:
    """给 `create_app` 的兜底: 没有注入更新器时, 也要有一个能答话的 disabled 状态。"""
    dist = distribution()
    return Updater(current_version=version, base_url="", distribution=dist,
                   platform=platform_key(dist), enabled=False,
                   disabled_reason="disabled")
