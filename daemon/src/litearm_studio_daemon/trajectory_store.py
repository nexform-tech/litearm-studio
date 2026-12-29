"""示教轨迹库的落盘 —— 权威副本放在 daemon 这一侧, 与 HTTP 端口无关。

为什么不再只放页面的 `localStorage` (PR #292 review 第 14 条): `localStorage` 按
**源** (scheme + host + port) 隔离。daemon 在 8765 被占用时会退到 8766 / 8767
(`ports` / `server.run`), 页面源跟着变, 之前存的轨迹就"不见了" —— 操作员会以为
录好的示教被删了。放到本地程序的用户数据目录之后, 换端口、重启 daemon 都还认得那份库;
页面那份 `localStorage` 降级为离线兜底 (前端负责)。

v2 布局: `trajectories.json` 是元数据清单 (`id/name/createdAt/sampleCount/durationMs`),
每条轨迹的采样点单独存在 `trajectories.json.d/<sha256(id)>.json` 里 —— 改名/删除/新增
只动一条轨迹, 不再整库重写。轨迹库条数固定上限 `MAX_TRAJECTORIES`, 写新轨迹时在锁内
校验。旧的整库数组文件在第一次读取时自动迁移成 v2 布局。
文件位置用 `LITEARM_STUDIO_TRAJECTORIES_PATH` 覆盖 —— 测试与"数据放别处"的操作员都要能改。
读一份坏文件**不抛**: 认不出来就当作空库, 不弄崩 daemon 也不删文件。
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any, List, Optional

from . import paths
from litearm_tool_trajectory import (
    Sample as ToolSample,
    Trajectory as ToolTrajectory,
    TrajectoryFormatError,
)

log = logging.getLogger("litearm_studio_daemon.trajectory_store")

#: Environment override for the trajectory library's location.
STORE_ENV = "LITEARM_STUDIO_TRAJECTORIES_PATH"

#: 轨迹库条数上限 (固定, 不可在界面调整)。
MAX_TRAJECTORIES = 500
#: 单条轨迹的采样点上限 (60000 ≈ 100Hz × 10 分钟)。
MAX_TRAJECTORY_SAMPLES = 60000
#: `PUT /api/trajectories/{id}` 收得下的单条轨迹请求体上限 (字节)。
MAX_TRAJECTORY_BYTES = 32 * 1024 * 1024
#: 导入接口读得下的 JSON 文件上限 (字节)。
MAX_IMPORT_BYTES = 128 * 1024 * 1024
MANIFEST_VERSION = 2


class LibraryFullError(ValueError):
    """轨迹条数已达配置的上限。"""


def default_store_path() -> Path:
    """``paths.default_data_dir()/trajectories.json``, or the env override.

    Linux ``$XDG_DATA_HOME/litearm-studio`` (default
    ``~/.local/share/litearm-studio``), macOS
    ``~/Library/Application Support/litearm-studio``, Windows
    ``%LOCALAPPDATA%\\litearm-studio``.  Existing files in the legacy config
    directory are migrated automatically on first load.
    """
    override = os.environ.get(STORE_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    return paths.default_data_dir() / "trajectories.json"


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


def _all_numbers(values: list) -> bool:
    return all(isinstance(v, (int, float)) and not isinstance(v, bool)
               for v in values)


def _validate_samples(where: str, samples: list) -> List[dict]:
    """样本级规则 (有限数/严格递增/关节数一致) 交给共享的轨迹模型校验。"""
    try:
        raw: List[ToolSample] = []
        for sample in samples:
            if not isinstance(sample, dict):
                raise ValueError("采样点必须是对象")
            t, q, dq = sample.get("t"), sample.get("q"), sample.get("dq")
            if not isinstance(q, list) or not isinstance(dq, list):
                raise ValueError("采样点 q / dq 必须是数组")
            if (isinstance(t, bool) or not isinstance(t, (int, float))
                    or not _all_numbers(q) or not _all_numbers(dq)):
                raise ValueError("采样点只能包含有限数值")
            raw.append(ToolSample(t=t, q=tuple(q), dq=tuple(dq)))
        if raw[0].t < 0:
            raise ValueError("采样点 t 不能为负数")
        ToolTrajectory(samples=raw, n_joints=len(raw[0].q) or 1)
    except (TrajectoryFormatError, TypeError, ValueError, OverflowError) as exc:
        raise ValueError(f"{where}的采样点无效: {exc}") from exc
    return [
        {"t": float(s.t), "q": [float(v) for v in s.q],
         "dq": [float(v) for v in s.dq]}
        for s in raw
    ]


def validate_trajectory(raw: Any, *, where: str = "轨迹") -> dict:
    """校验并规整单条轨迹; 不合法时抛 ``ValueError`` (中文原因)。"""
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
    return {
        "id": traj_id,
        "name": name,
        "createdAt": created_at,
        "samples": _validate_samples(where, samples),
    }


def trajectory_meta(trajectory: dict) -> dict:
    samples = trajectory["samples"]
    duration_ms = max(0, int(round((samples[-1]["t"] - samples[0]["t"]) * 1000)))
    return {
        "id": trajectory["id"],
        "name": trajectory["name"],
        "createdAt": trajectory["createdAt"],
        "sampleCount": len(samples),
        "durationMs": duration_ms,
    }


def _validate_meta(value: Any, index: int) -> dict:
    where = f"第 {index} 条轨迹记录"
    if not isinstance(value, dict):
        raise ValueError(f"{where}必须是对象")
    traj_id = value.get("id")
    if not isinstance(traj_id, str) or not traj_id.strip():
        raise ValueError(f"{where}缺少非空的 id")
    name = value.get("name")
    if not isinstance(name, str):
        raise ValueError(f"{where}的 name 必须是字符串")
    created_at = _finite_number(value.get("createdAt"))
    if created_at is None:
        raise ValueError(f"{where}的 createdAt 必须是有限数值")
    sample_count = value.get("sampleCount")
    if (isinstance(sample_count, bool) or not isinstance(sample_count, int)
            or sample_count < 2 or sample_count > MAX_TRAJECTORY_SAMPLES):
        raise ValueError(f"{where}的 sampleCount 无效")
    duration_ms = _finite_number(value.get("durationMs"))
    if duration_ms is None or duration_ms < 0:
        raise ValueError(f"{where}的 durationMs 无效")
    return {
        "id": traj_id,
        "name": name,
        "createdAt": created_at,
        "sampleCount": int(sample_count),
        "durationMs": duration_ms,
    }


def validate_library(value: Any, *, max_count: Optional[int] = None) -> List[dict]:
    """校验并规整一份轨迹列表; 不合法时抛 ``ValueError`` (中文原因)。"""
    if not isinstance(value, list):
        raise ValueError("轨迹库必须是数组")
    if max_count is not None and len(value) > max_count:
        raise ValueError(f"轨迹库最多保存 {max_count} 条轨迹")
    return [validate_trajectory(raw, where=f"第 {index} 条轨迹")
            for index, raw in enumerate(value, start=1)]


def parse_import_payload(value: Any) -> list:
    """从导入 JSON 的根值取出原始轨迹列表 (支持导出包装对象与旧版数组)。"""
    if isinstance(value, list):
        items = value
    elif isinstance(value, dict) and isinstance(value.get("trajectories"), list):
        items = value["trajectories"]
    else:
        raise ValueError("导入文件必须是轨迹数组或包含 trajectories 数组的对象")
    if not items:
        raise ValueError("导入文件里没有轨迹")
    return items


def _body_text(traj_id: str, samples: List[dict]) -> str:
    return json.dumps({"id": traj_id, "samples": samples}, ensure_ascii=False,
                      allow_nan=False, separators=(",", ":")) + "\n"


class TrajectoryStore:
    """轨迹库的文件存取 —— 读写都在锁里, 写盘用临时文件 + ``os.replace``。

    ⚠ 构造**不碰磁盘**: 无界面/未录制时不该因为数据目录不可写就让 daemon 起不来;
    也只有真正请求 `/api/trajectories` 时才需要这份文件。
    """

    def __init__(self, path: Optional[Path] = None) -> None:
        self.path = Path(path) if path is not None else default_store_path()
        self._bodies_dir = self.path.with_name(self.path.name + ".d")
        self._legacy_path = (
            paths.legacy_store_path("trajectories.json")
            if path is None and not os.environ.get(STORE_ENV, "").strip()
            else None
        )
        self._lock = threading.Lock()

    def _body_path(self, traj_id: str) -> Path:
        digest = hashlib.sha256(traj_id.encode("utf-8")).hexdigest()
        return self._bodies_dir / f"{digest}.json"

    @staticmethod
    def _atomic_write_text(path: Path, text: str, *, prefix: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=prefix,
                                   suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())
            # 原子替换: 读到一半崩掉也不会留下半份 JSON。
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def _write_manifest_locked(self, metas: List[dict]) -> None:
        text = json.dumps(
            {"version": MANIFEST_VERSION, "trajectories": metas},
            ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
        self._atomic_write_text(self.path, text, prefix=".trajectories-")

    def _migrate_legacy_locked(self, items: List[dict]) -> List[dict]:
        metas = [trajectory_meta(item) for item in items]
        for item, meta in zip(items, metas):
            self._atomic_write_text(
                self._body_path(meta["id"]),
                _body_text(meta["id"], item["samples"]),
                prefix=".trajectory-")
        self._write_manifest_locked(metas)
        return metas

    def _load_index_locked(self) -> List[dict]:
        if self._legacy_path is not None:
            paths.migrate_legacy_file(self.path, self._legacy_path)
        try:
            text = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return []
        except (OSError, UnicodeDecodeError) as exc:
            log.warning("读不了示教轨迹库 %s (按空库处理): %s", self.path, exc)
            return []
        try:
            parsed = json.loads(text)
        except ValueError as exc:
            log.warning("示教轨迹库不是合法 JSON %s (按空库处理): %s",
                        self.path, exc)
            return []
        if isinstance(parsed, list):
            try:
                items = [validate_trajectory(raw, where=f"第 {index} 条轨迹")
                         for index, raw in enumerate(parsed, start=1)]
            except ValueError as exc:
                log.warning("示教轨迹库形状不对 %s (按空库处理): %s",
                            self.path, exc)
                return []
            try:
                return self._migrate_legacy_locked(items)
            except OSError as exc:
                log.warning("无法把旧格式示教轨迹库 %s 迁移到新布局: %s",
                            self.path, exc)
                return []
        if (isinstance(parsed, dict)
                and parsed.get("version") == MANIFEST_VERSION
                and isinstance(parsed.get("trajectories"), list)):
            try:
                return [_validate_meta(value, index)
                        for index, value in enumerate(
                            parsed["trajectories"], start=1)]
            except ValueError as exc:
                log.warning("示教轨迹库形状不对 %s (按空库处理): %s",
                            self.path, exc)
                return []
        log.warning("示教轨迹库形状不对 %s (按空库处理): %s", self.path, "未知格式")
        return []

    def _read_trajectory_locked(self, meta: dict) -> Optional[dict]:
        try:
            text = self._body_path(meta["id"]).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            log.warning("读不了示教轨迹 %s 的采样点文件 (按缺失处理): %s",
                        meta["id"], exc)
            return None
        try:
            parsed = json.loads(text)
        except ValueError as exc:
            log.warning("示教轨迹 %s 的采样点文件不是合法 JSON: %s",
                        meta["id"], exc)
            return None
        if (not isinstance(parsed, dict) or parsed.get("id") != meta["id"]
                or not isinstance(parsed.get("samples"), list)):
            log.warning("示教轨迹 %s 的采样点文件形状不对", meta["id"])
            return None
        try:
            return validate_trajectory({
                "id": meta["id"],
                "name": meta["name"],
                "createdAt": meta["createdAt"],
                "samples": parsed["samples"],
            }, where=f"轨迹 {meta['id']}")
        except ValueError as exc:
            log.warning("示教轨迹 %s 的采样点文件无效: %s", meta["id"], exc)
            return None

    # ------------------------------------------------------------------ reading
    def list_trajectories(self) -> List[dict]:
        """元数据清单 (按库内顺序); 缺失/损坏/形状不对一律当作空库。"""
        with self._lock:
            return [dict(meta) for meta in self._load_index_locked()]

    def get_trajectory(self, traj_id: str) -> Optional[dict]:
        """单条完整轨迹 (`id/name/createdAt/samples`); 不存在或读不出返回 ``None``。"""
        with self._lock:
            metas = self._load_index_locked()
            meta = next((item for item in metas if item["id"] == traj_id), None)
            if meta is None:
                return None
            return self._read_trajectory_locked(meta)

    # ------------------------------------------------------------------ writing
    def save_trajectory(self, raw: Any) -> dict:
        """新增或替换一条轨迹 (按 id), 返回元数据; 条数满抛 ``LibraryFullError``。"""
        trajectory = validate_trajectory(raw, where="轨迹")
        meta = trajectory_meta(trajectory)
        body_text = _body_text(trajectory["id"], trajectory["samples"])
        with self._lock:
            metas = self._load_index_locked()
            index = next((i for i, item in enumerate(metas)
                          if item["id"] == meta["id"]), None)
            if index is None:
                if len(metas) >= MAX_TRAJECTORIES:
                    raise LibraryFullError(
                        f"轨迹库最多保存 {MAX_TRAJECTORIES} 条轨迹")
                next_metas = [meta, *metas]
            else:
                next_metas = list(metas)
                next_metas[index] = meta
            self._atomic_write_text(self._body_path(meta["id"]), body_text,
                                    prefix=".trajectory-")
            self._write_manifest_locked(next_metas)
        return dict(meta)

    def rename_trajectory(self, traj_id: str, name: Any) -> Optional[dict]:
        """只改清单里的名称; 找不到该 id 返回 ``None``。"""
        if not isinstance(name, str):
            raise ValueError("name 必须是字符串")
        with self._lock:
            metas = self._load_index_locked()
            index = next((i for i, item in enumerate(metas)
                          if item["id"] == traj_id), None)
            if index is None:
                return None
            updated = {**metas[index], "name": name}
            next_metas = list(metas)
            next_metas[index] = updated
            self._write_manifest_locked(next_metas)
        return dict(updated)

    def delete_trajectory(self, traj_id: str) -> bool:
        with self._lock:
            metas = self._load_index_locked()
            remaining = [item for item in metas if item["id"] != traj_id]
            if len(remaining) == len(metas):
                return False
            self._write_manifest_locked(remaining)
            try:
                self._body_path(traj_id).unlink()
            except OSError:
                pass
        return True

    def import_trajectories(self, raw_items: list) -> List[dict]:
        """整批导入: 先全部校验、再查条数上限, 通过后一次写清单; 返回导入的元数据。"""
        items = [validate_trajectory(raw, where=f"第 {index} 条轨迹")
                 for index, raw in enumerate(raw_items, start=1)]
        with self._lock:
            metas = self._load_index_locked()
            if len(metas) + len(items) > MAX_TRAJECTORIES:
                raise LibraryFullError(
                    f"轨迹库最多保存 {MAX_TRAJECTORIES} 条轨迹"
                    f"（已有 {len(metas)} 条，本次导入 {len(items)} 条）")
            known_ids = {item["id"] for item in metas}
            new_metas: List[dict] = []
            bodies: List[tuple] = []
            for item in items:
                traj_id = item["id"]
                if traj_id in known_ids:
                    traj_id = str(uuid.uuid4())
                known_ids.add(traj_id)
                imported = {**item, "id": traj_id}
                meta = trajectory_meta(imported)
                new_metas.append(meta)
                bodies.append((meta["id"],
                               _body_text(meta["id"], imported["samples"])))
            for traj_id, text in bodies:
                self._atomic_write_text(self._body_path(traj_id), text,
                                        prefix=".trajectory-")
            self._write_manifest_locked([*new_metas, *metas])
        return [dict(meta) for meta in new_metas]
