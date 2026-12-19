"""界面时间显示设置的落盘 —— 权威副本放在 daemon 这一侧，与 HTTP 端口无关。

`localStorage` 按**源**（scheme + host + port）隔离：daemon 在 8765 被占用时会退到
8766 / 8767，页面源跟着变，之前选的时区和 12/24 小时制就读不到了（PR #306 review）。
放到本地程序的配置目录之后，换端口、重启 daemon 都还认得这份设置；页面那份
`localStorage` 降级为离线兜底。

文件位置与轨迹库/机械臂端口记录同构（`$XDG_CONFIG_HOME/litearm-studio/display-settings.json`），
用 `LITEARM_STUDIO_DISPLAY_SETTINGS_PATH` 覆盖 —— 测试与"配置放别处"的操作员都要能改。
读一份坏文件**不抛**：认不出来就当作没有设置，不弄崩 daemon 也不删文件。
"""
from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
from pathlib import Path
from typing import Any, Optional

log = logging.getLogger("litearm_studio_daemon.display_settings_store")

#: Environment override for the display settings file's location.
STORE_ENV = "LITEARM_STUDIO_DISPLAY_SETTINGS_PATH"

#: `PUT /api/display-settings` 收得下的请求体上限 (字节) —— 一份设置只有几十字节。
MAX_BODY_BYTES = 4096
#: IANA 时区名的长度上限，挡下离谱的字符串。
MAX_TIME_ZONE_LENGTH = 128


def default_store_path() -> Path:
    """``$XDG_CONFIG_HOME/litearm-studio/display-settings.json``, expanded."""
    override = os.environ.get(STORE_ENV)
    if override:
        return Path(override).expanduser()
    base = os.environ.get("XDG_CONFIG_HOME")
    root = Path(base).expanduser() if base else Path.home() / ".config"
    return root / "litearm-studio" / "display-settings.json"


def validate_settings(value: Any) -> dict:
    """校验并规整一份时间显示设置; 不合法时抛 ``ValueError`` (中文原因)。

    只保留约定字段 (`timeZone` / `hour12`)，不把请求里的任意杂项写进磁盘。
    时区名是否被运行时认得留给页面校验（`Intl` 的可用名字与 Python 的不完全一致）；
    这里只挡形状与长度。
    """
    if not isinstance(value, dict):
        raise ValueError("时间显示设置必须是对象")
    time_zone = value.get("timeZone")
    if time_zone is not None:
        if not isinstance(time_zone, str):
            raise ValueError("timeZone 必须是字符串或 null")
        time_zone = time_zone.strip()
        if len(time_zone) > MAX_TIME_ZONE_LENGTH:
            raise ValueError(f"timeZone 不能超过 {MAX_TIME_ZONE_LENGTH} 个字符")
        if not time_zone:
            time_zone = None
    hour12 = value.get("hour12", False)
    if not isinstance(hour12, bool):
        raise ValueError("hour12 必须是布尔值")
    return {"timeZone": time_zone, "hour12": hour12}


class DisplaySettingsStore:
    """时间显示设置的文件存取 —— 读写都在锁里, 写盘用临时文件 + ``os.replace``。

    ⚠ 构造**不碰磁盘**: 配置目录不可写时不该让 daemon 起不来; 也只有真正请求
    `/api/display-settings` 时才需要这份文件。
    """

    def __init__(self, path: Optional[Path] = None) -> None:
        self.path = Path(path) if path is not None else default_store_path()
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ reading
    def load(self) -> Optional[dict]:
        """读回设置; 缺失/损坏/形状不对一律当作没有设置 (并记一条警告)。"""
        with self._lock:
            try:
                text = self.path.read_text(encoding="utf-8")
            except FileNotFoundError:
                return None
            except (OSError, UnicodeDecodeError) as exc:
                log.warning("读不了时间显示设置 %s (按未设置处理): %s",
                            self.path, exc)
                return None
            try:
                parsed = json.loads(text)
            except ValueError as exc:
                log.warning("时间显示设置不是合法 JSON %s (按未设置处理): %s",
                            self.path, exc)
                return None
            try:
                return validate_settings(parsed)
            except ValueError as exc:
                log.warning("时间显示设置形状不对 %s (按未设置处理): %s",
                            self.path, exc)
                return None

    # ------------------------------------------------------------------ writing
    def save(self, settings: Any) -> dict:
        """原子地写回设置; 失败抛 ``OSError`` 让 HTTP 如实回写失败。"""
        item = validate_settings(settings)
        text = json.dumps(item, ensure_ascii=False, allow_nan=False,
                          separators=(",", ":")) + "\n"
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=str(self.path.parent),
                                       prefix=".display-settings-",
                                       suffix=".json")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    handle.write(text)
                    handle.flush()
                    os.fsync(handle.fileno())
                # 原子替换: 读到一半崩掉也不会留下半份 JSON。
                os.replace(tmp, self.path)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
        return item
