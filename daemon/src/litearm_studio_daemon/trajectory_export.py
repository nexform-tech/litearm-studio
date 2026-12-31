"""Stream trajectories one at a time to the chosen file so large libraries never
need to fit in page or daemon memory. Format matches `buildTrajectoryExportJson`."""

from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import List

from .trajectory_store import TrajectoryStore

EXPORT_FORMAT = "litearm-studio.trajectories"


class TrajectoryExportError(ValueError):
    pass


def _iso_now() -> str:
    now = datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def _read_trajectory(store: TrajectoryStore, traj_id: str) -> dict:
    trajectory = store.get_trajectory(traj_id)
    if trajectory is None:
        raise TrajectoryExportError(f"轨迹不存在或无法读取: {traj_id}")
    return trajectory


def export_to_file(store: TrajectoryStore, ids: List[str], target: Path) -> int:
    target = Path(target)
    fd, tmp = tempfile.mkstemp(dir=str(target.parent),
                               prefix=f".{target.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(
                '{"format":"' + EXPORT_FORMAT + '","version":1,"exportedAt":"'
                + _iso_now() + '","trajectories":[')
            count = 0
            for traj_id in ids:
                trajectory = _read_trajectory(store, traj_id)
                if count > 0:
                    handle.write(",")
                handle.write(json.dumps(trajectory, ensure_ascii=False,
                                        allow_nan=False, separators=(",", ":")))
                count += 1
            handle.write("]}\n")
            handle.flush()
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return count
