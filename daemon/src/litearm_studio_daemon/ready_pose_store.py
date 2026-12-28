"""就绪/折叠姿态的落盘 —— 权威副本放在 daemon 这一侧，与 HTTP 端口无关。

`localStorage` 按**源**（scheme + host + port）隔离：daemon 在 8765 被占用时会退到
8766 / 8767，页面源一变，操作员保存的自定义就绪姿态就读不到了。这里把这份记录存到
`$XDG_CONFIG_HOME/litearm-studio/ready-pose.json`，用 `LITEARM_STUDIO_READY_POSE_PATH`
覆盖 —— 换端口、重启 daemon 都还认得。页面那份 `localStorage` 降级为缓存与离线兜底。

记录形状与前端一致：`{"version": 1, "custom": true, "joints": [...]}`，或
`{"version": 1, "custom": false}`（恢复出厂默认）。读一份坏文件**不抛**：认不出来就
当作没有记录，不弄崩 daemon 也不删文件。
"""
from __future__ import annotations

import json
import logging
import math
import os
import tempfile
import threading
from pathlib import Path
from typing import Any, List, Optional, Sequence, Tuple

log = logging.getLogger("litearm_studio_daemon.ready_pose_store")

#: Environment override for the ready pose file's location.
STORE_ENV = "LITEARM_STUDIO_READY_POSE_PATH"

#: 记录版本 —— 与前端 `READY_POSE_STORAGE_VERSION` 同口径。
RECORD_VERSION = 1
#: `PUT /api/ready-pose` 收得下的请求体上限 (字节) —— 一条记录只有几十字节。
MAX_BODY_BYTES = 4096

#: 出厂默认的就绪/折叠姿态（rad），按当前臂轴数裁剪/补 0。
DEFAULT_JOINTS: Tuple[float, ...] = (0.0, 0.5, 0.0, -1.0, 0.0, 0.6, 0.0)


def default_store_path() -> Path:
    """``$XDG_CONFIG_HOME/litearm-studio/ready-pose.json``, expanded."""
    override = os.environ.get(STORE_ENV)
    if override:
        return Path(override).expanduser()
    base = os.environ.get("XDG_CONFIG_HOME")
    root = Path(base).expanduser() if base else Path.home() / ".config"
    return root / "litearm-studio" / "ready-pose.json"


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


def fit_joints(values: Sequence[float], count: int, fill: float = 0.0) -> List[float]:
    """把默认姿态裁剪/补齐到 ``count`` 个关节。"""
    n = max(0, int(count))
    return [float(values[i]) if i < len(values) else float(fill) for i in range(n)]


def validate_joints(joints: Any, joint_count: int, limits: Any = None) -> Optional[dict]:
    """校验候选姿态：轴数、有限数、软限位；合法返回 ``None``，否则返回原因。"""
    expected = int(joint_count)
    if not isinstance(joints, (list, tuple)):
        return {"reason": "count", "expected": expected, "actual": 0}
    if len(joints) != expected:
        return {"reason": "count", "expected": expected, "actual": len(joints)}
    for i in range(expected):
        value = joints[i]
        if (isinstance(value, bool) or not isinstance(value, (int, float))
                or not math.isfinite(float(value))):
            return {"reason": "nonFinite", "joint": i + 1}
        limit = limits[i] if limits and i < len(limits) else None
        if limit is not None:
            lo = limit.get("min") if isinstance(limit, dict) else limit[0]
            hi = limit.get("max") if isinstance(limit, dict) else limit[1]
            if float(value) < float(lo) or float(value) > float(hi):
                return {"reason": "outOfLimits", "joint": i + 1,
                        "value": float(value), "min": float(lo), "max": float(hi)}
    return None


def resolve_ready_pose(stored: Any, joint_count: int, limits: Any = None) -> dict:
    """按当前臂的轴数与软限位解析生效姿态；自定义不合法时回退出厂默认。"""
    count = int(joint_count)
    if isinstance(stored, dict) and stored.get("custom") and stored.get("joints"):
        if validate_joints(stored["joints"], count, limits) is None:
            return {"joints": [float(v) for v in stored["joints"]], "custom": True}
    return {"joints": fit_joints(DEFAULT_JOINTS, count), "custom": False}


def validate_pose(value: Any) -> dict:
    """校验并规整一条就绪姿态记录; 不合法时抛 ``ValueError`` (中文原因)。"""
    if not isinstance(value, dict):
        raise ValueError("就绪姿态必须是对象")
    version = value.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version != RECORD_VERSION:
        raise ValueError(f"version 必须是 {RECORD_VERSION}")
    custom = value.get("custom")
    if not isinstance(custom, bool):
        raise ValueError("custom 必须是布尔值")
    if not custom:
        return {"version": RECORD_VERSION, "custom": False}
    joints = value.get("joints")
    if not isinstance(joints, list) or len(joints) == 0:
        raise ValueError("自定义就绪姿态必须包含非空 joints 数组")
    numbers = []
    for index, component in enumerate(joints, start=1):
        number = _finite_number(component)
        if number is None:
            raise ValueError(f"joints 第 {index} 个分量必须是有限数值")
        numbers.append(number)
    return {"version": RECORD_VERSION, "custom": True, "joints": numbers}


class ReadyPoseStore:
    """就绪姿态记录的文件存取 —— 读写都在锁里, 写盘用临时文件 + ``os.replace``。

    ⚠ 构造**不碰磁盘**: 配置目录不可写时不该让 daemon 起不来; 也只有真正请求
    `/api/ready-pose` 时才需要这份文件。
    """

    def __init__(self, path: Optional[Path] = None) -> None:
        self.path = Path(path) if path is not None else default_store_path()
        self._lock = threading.Lock()

    def load(self) -> Optional[dict]:
        """读回记录; 缺失/损坏/形状不对一律当作没有记录 (并记一条警告)。"""
        with self._lock:
            try:
                text = self.path.read_text(encoding="utf-8")
            except FileNotFoundError:
                return None
            except (OSError, UnicodeDecodeError) as exc:
                log.warning("读不了就绪姿态 %s (按未设置处理): %s", self.path, exc)
                return None
            try:
                parsed = json.loads(text)
            except ValueError as exc:
                log.warning("就绪姿态不是合法 JSON %s (按未设置处理): %s",
                            self.path, exc)
                return None
            try:
                return validate_pose(parsed)
            except ValueError as exc:
                log.warning("就绪姿态形状不对 %s (按未设置处理): %s", self.path, exc)
                return None

    def save(self, pose: Any) -> dict:
        """原子地写回记录; 失败抛 ``OSError`` 让 HTTP 如实回写失败。"""
        item = validate_pose(pose)
        text = json.dumps(item, ensure_ascii=False, allow_nan=False,
                          separators=(",", ":")) + "\n"
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=str(self.path.parent),
                                       prefix=".ready-pose-",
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
