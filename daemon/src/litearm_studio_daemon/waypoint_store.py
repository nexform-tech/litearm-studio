"""笛卡尔路点列表的落盘 —— 权威副本放在 daemon 这一侧, 与 HTTP 端口无关。

与示教轨迹库 (`trajectory_store.py`) 同一条理由: `localStorage` 按**源** (scheme +
host + port) 隔离, daemon 在 8765 被占用时会退到 8766 / 8767, 页面源一变, 之前记的
路点就"不见了"。这里把当前工作路点列表存到平台的用户数据目录
(`paths.default_data_dir()`): Linux `$XDG_DATA_HOME/litearm-studio`, 默认
`~/.local/share/litearm-studio`; macOS `~/Library/Application Support/litearm-studio`;
Windows `%LOCALAPPDATA%\\litearm-studio`。用 `LITEARM_STUDIO_WAYPOINTS_PATH`
覆盖 —— 换端口、重启 daemon 都还认得。旧版本放在配置目录
(`$XDG_CONFIG_HOME/litearm-studio` / `~/.config/litearm-studio`) 的那份在第一次
`load()` 时自动迁移过来 (`paths.migrate_legacy_file`)。

读一份坏文件**不抛**: 认不出来就当作空列表, 不弄崩 daemon 也不删文件。
"""
from __future__ import annotations

import json
import logging
import math
import os
import tempfile
import threading
from pathlib import Path
from typing import Any, List, Optional

from . import paths

log = logging.getLogger("litearm_studio_daemon.waypoint_store")

#: Environment override for the waypoint list's location.
STORE_ENV = "LITEARM_STUDIO_WAYPOINTS_PATH"

#: 路点上限 —— 与固件 `CART_MAX_GOAL` / 前端 `MAX_WAYPOINTS` 同口径。
MAX_WAYPOINTS = 32
#: `PUT /api/waypoints` 收得下的请求体上限 (字节)。32 个 6 元组远小于此值。
MAX_POSES_BYTES = 64 * 1024


def default_store_path() -> Path:
    """平台用户数据目录下的 ``waypoints.json``, expanded.

    Linux `$XDG_DATA_HOME/litearm-studio`, 默认 `~/.local/share/litearm-studio`;
    macOS `~/Library/Application Support/litearm-studio`;
    Windows `%LOCALAPPDATA%\\litearm-studio`。`LITEARM_STUDIO_WAYPOINTS_PATH`
    覆盖默认位置 (此时不迁移旧配置目录里的文件)。
    """
    override = os.environ.get(STORE_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    return paths.default_data_dir() / "waypoints.json"


def _finite_number(value: Any) -> Any:
    """有限数值 (排除 bool) 原样返回, 否则返回 ``None``。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        if not math.isfinite(value):
            return None
    except OverflowError:
        return None
    return value


def validate_poses(value: Any) -> List[List[Any]]:
    """校验并规整一份路点列表; 不合法时抛 ``ValueError`` (中文原因)。"""
    if not isinstance(value, list):
        raise ValueError("路点列表必须是数组")
    if len(value) > MAX_WAYPOINTS:
        raise ValueError(f"路点最多保存 {MAX_WAYPOINTS} 个")
    out: List[List[Any]] = []
    for index, pose in enumerate(value, start=1):
        if not isinstance(pose, (list, tuple)) or len(pose) != 6:
            raise ValueError(
                f"第 {index} 个路点必须是 6 个数值 [x, y, z, rx, ry, rz]")
        numbers: List[Any] = []
        for axis, component in enumerate(pose, start=1):
            number = _finite_number(component)
            if number is None:
                raise ValueError(
                    f"第 {index} 个路点第 {axis} 个分量必须是有限数值")
            numbers.append(number)
        out.append(numbers)
    return out


class WaypointStore:
    """路点列表的文件存取 —— 读写都在锁里, 写盘用临时文件 + ``os.replace``。

    ⚠ 构造**不碰磁盘**: 没有路点时不该因为数据目录不可写就让 daemon 起不来;
    也只有真正请求 `/api/waypoints` 时才需要这份文件。
    """

    def __init__(self, path: Optional[Path] = None) -> None:
        self.path = Path(path) if path is not None else default_store_path()
        # 只有用默认位置 (且没被环境变量覆盖) 时才迁移旧配置目录里的文件。
        self._legacy_path = (
            paths.legacy_store_path("waypoints.json")
            if path is None and not os.environ.get(STORE_ENV, "").strip()
            else None
        )
        self._lock = threading.Lock()

    def load(self) -> List[List[Any]]:
        """读回路点列表; 缺失/损坏/形状不对一律当作空列表 (并记一条警告)。"""
        with self._lock:
            if self._legacy_path is not None:
                paths.migrate_legacy_file(self.path, self._legacy_path)
            try:
                text = self.path.read_text(encoding="utf-8")
            except FileNotFoundError:
                return []
            except (OSError, UnicodeDecodeError) as exc:
                log.warning("读不了路点列表 %s (按空列表处理): %s",
                            self.path, exc)
                return []
            try:
                parsed = json.loads(text)
            except ValueError as exc:
                log.warning("路点列表不是合法 JSON %s (按空列表处理): %s",
                            self.path, exc)
                return []
            try:
                if not isinstance(parsed, dict) or "poses" not in parsed:
                    raise ValueError('expected {"poses": [...]}')
                return validate_poses(parsed["poses"])
            except ValueError as exc:
                log.warning("路点列表形状不对 %s (按空列表处理): %s",
                            self.path, exc)
                return []

    def save(self, poses: List[List[Any]]) -> None:
        """原子地写回整份路点列表; 失败抛 ``OSError`` 让 HTTP 如实回写失败。"""
        text = json.dumps({"poses": poses}, ensure_ascii=False,
                          allow_nan=False, separators=(",", ":")) + "\n"
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=str(self.path.parent),
                                       prefix=".waypoints-",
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
