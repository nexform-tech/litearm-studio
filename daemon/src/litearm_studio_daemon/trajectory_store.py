"""示教轨迹库的落盘 —— 权威副本放在 daemon 这一侧, 与 HTTP 端口无关。

为什么不再只放页面的 `localStorage` (PR #292 review 第 14 条): `localStorage` 按
**源** (scheme + host + port) 隔离。daemon 在 8765 被占用时会退到 8766 / 8767
(`ports` / `server.run`), 页面源跟着变, 之前存的轨迹就"不见了" —— 操作员会以为
录好的示教被删了。放到本地程序的配置目录之后, 换端口、重启 daemon 都还认得那份库;
页面那份 `localStorage` 降级为离线兜底 (前端负责)。

文件位置与机械臂端口记录同构 (`$XDG_CONFIG_HOME/litearm-studio/trajectories.json`),
用 `LITEARM_STUDIO_TRAJECTORIES_PATH` 覆盖 —— 测试与"配置放别处"的操作员都要能改。
读一份坏文件**不抛**: 认不出来就当作空库, 不弄崩 daemon 也不删文件。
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

log = logging.getLogger("litearm_studio_daemon.trajectory_store")

#: Environment override for the trajectory library's location.
STORE_ENV = "LITEARM_STUDIO_TRAJECTORIES_PATH"

#: 轨迹库条数上限 —— 与前端 `TRAJECTORY_MAX` 同口径。
MAX_TRAJECTORIES = 10
#: 单条轨迹的采样点上限 (60000 ≈ 100Hz × 10 分钟)。
MAX_TRAJECTORY_SAMPLES = 60000
#: `PUT /api/trajectories` 收得下的请求体上限 (字节)。整份库在写盘前要待在内存里,
#: 给一条明确的拒绝线; 正常 10 条 × 6 万点紧凑 JSON 也在几十 MB 以内。
MAX_LIBRARY_BYTES = 32 * 1024 * 1024


def default_store_path() -> Path:
    """``$XDG_CONFIG_HOME/litearm-studio/trajectories.json``, expanded."""
    override = os.environ.get(STORE_ENV)
    if override:
        return Path(override).expanduser()
    base = os.environ.get("XDG_CONFIG_HOME")
    root = Path(base).expanduser() if base else Path.home() / ".config"
    return root / "litearm-studio" / "trajectories.json"


def _finite_number(value: Any) -> Any:
    """有限数值 (排除 bool) 原样返回, 否则返回 ``None``。

    ``math.isfinite`` 对超大的 Python int 会抛 ``OverflowError`` (转 float 溢出),
    那也算"不是可表示的 JSON 有限数"。
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        if not math.isfinite(value):
            return None
    except OverflowError:
        return None
    return value


def _validate_sample(index: int, sample: Any, prev_t: Any,
                     joint_count: Optional[int]) -> dict:
    where = f"第 {index} 条轨迹"
    if not isinstance(sample, dict):
        raise ValueError(f"{where}的采样点必须是对象")
    t = _finite_number(sample.get("t"))
    if t is None:
        raise ValueError(f"{where}的采样点 t 必须是有限数值")
    if t < 0:
        raise ValueError(f"{where}的采样点 t 不能为负数")
    if prev_t is not None and t <= prev_t:
        raise ValueError(f"{where}的采样点 t 必须严格递增")

    q = sample.get("q")
    dq = sample.get("dq")
    if not isinstance(q, list) or not q:
        raise ValueError(f"{where}的采样点 q 必须是非空数值数组")
    if not isinstance(dq, list) or not dq:
        raise ValueError(f"{where}的采样点 dq 必须是非空数值数组")
    if len(q) != len(dq):
        raise ValueError(f"{where}的采样点 q 与 dq 长度必须一致")
    if joint_count is not None and len(q) != joint_count:
        raise ValueError(f"{where}各采样点的关节数必须一致")
    q_out: List[Any] = []
    for value in q:
        number = _finite_number(value)
        if number is None:
            raise ValueError(f"{where}的采样点 q 只能包含有限数值")
        q_out.append(number)
    dq_out: List[Any] = []
    for value in dq:
        number = _finite_number(value)
        if number is None:
            raise ValueError(f"{where}的采样点 dq 只能包含有限数值")
        dq_out.append(number)
    return {"t": t, "q": q_out, "dq": dq_out}


def _validate_trajectory(index: int, raw: Any) -> dict:
    where = f"第 {index} 条轨迹"
    if not isinstance(raw, dict):
        raise ValueError(f"{where}必须是对象")
    traj_id = raw.get("id")
    if not isinstance(traj_id, str) or not traj_id.strip():
        raise ValueError(f"{where}缺少非空的 id")
    name = raw.get("name")
    if not isinstance(name, str):
        raise ValueError(f"{where}的 name 必须是字符串")
    created_at = _finite_number(raw.get("createdAt"))
    if created_at is None:
        raise ValueError(f"{where}的 createdAt 必须是有限数值")
    samples = raw.get("samples")
    if not isinstance(samples, list):
        raise ValueError(f"{where}的 samples 必须是数组")
    if len(samples) < 2:
        raise ValueError(f"{where}至少需要 2 个采样点")
    if len(samples) > MAX_TRAJECTORY_SAMPLES:
        raise ValueError(
            f"{where}的采样点不能超过 {MAX_TRAJECTORY_SAMPLES} 个")

    out_samples: List[dict] = []
    prev_t: Any = None
    joint_count: Optional[int] = None
    for sample_index, sample in enumerate(samples, start=1):
        normalized = _validate_sample(index, sample, prev_t, joint_count)
        if joint_count is None:
            joint_count = len(normalized["q"])
        prev_t = normalized["t"]
        out_samples.append(normalized)
    return {
        "id": traj_id,
        "name": name,
        "createdAt": created_at,
        "samples": out_samples,
    }


def validate_library(value: Any) -> List[dict]:
    """校验并规整一份轨迹库; 不合法时抛 ``ValueError`` (中文原因)。

    **不静默丢条目**: 前端在 PUT 时整份替换库, 悄悄丢掉一条会让操作员以为存上了。
    只保留约定字段 (`id/name/createdAt/samples`, 采样点 `t/q/dq`), 不把请求里的
    任意杂项写进磁盘。
    """
    if not isinstance(value, list):
        raise ValueError("轨迹库必须是数组")
    if len(value) > MAX_TRAJECTORIES:
        raise ValueError(f"轨迹库最多保存 {MAX_TRAJECTORIES} 条轨迹")
    return [_validate_trajectory(index, raw)
            for index, raw in enumerate(value, start=1)]


class TrajectoryStore:
    """轨迹库的文件存取 —— 读写都在锁里, 写盘用临时文件 + ``os.replace``。

    ⚠ 构造**不碰磁盘**: 无界面/未录制时不该因为配置目录不可写就让 daemon 起不来;
    也只有真正请求 `/api/trajectories` 时才需要这份文件。
    """

    def __init__(self, path: Optional[Path] = None) -> None:
        self.path = Path(path) if path is not None else default_store_path()
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ reading
    def load(self) -> List[dict]:
        """读回整份轨迹库; 缺失/损坏/形状不对一律当作空库 (并记一条警告)。"""
        with self._lock:
            try:
                text = self.path.read_text(encoding="utf-8")
            except FileNotFoundError:
                return []
            except (OSError, UnicodeDecodeError) as exc:
                log.warning("读不了示教轨迹库 %s (按空库处理): %s",
                            self.path, exc)
                return []
            try:
                parsed = json.loads(text)
            except ValueError as exc:
                log.warning("示教轨迹库不是合法 JSON %s (按空库处理): %s",
                            self.path, exc)
                return []
            try:
                return validate_library(parsed)
            except ValueError as exc:
                log.warning("示教轨迹库形状不对 %s (按空库处理): %s",
                            self.path, exc)
                return []

    # ------------------------------------------------------------------ writing
    def save(self, trajectories: List[dict]) -> None:
        """原子地写回整份轨迹库; 失败抛 ``OSError`` 让 HTTP 如实回写失败。"""
        # 先序列化再碰磁盘: 不可序列化的值 (或 NaN) 不该先在磁盘上留一个临时文件。
        text = json.dumps(trajectories, ensure_ascii=False, allow_nan=False,
                          separators=(",", ":")) + "\n"
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=str(self.path.parent),
                                       prefix=".trajectories-",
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
