"""Offline hand-eye calibration session.

Wraps ``handeye_studio.state.AppState`` and the engine workflow (load dataset,
detect boards, solve, export) as daemon commands ``handeye.*``. Every piece of
calibration logic comes from the library; this module only validates command
parameters, maps labels to stable codes, and keeps the state the UI reads.

Commands (all synchronous, run on a worker thread by the server):

* ``handeye.status``
* ``handeye.set_mode`` {mode}
* ``handeye.load_demo`` {mode}
* ``handeye.load_dataset`` {path}
* ``handeye.set_thresholds`` {min_corners?, max_reproj_px?}
* ``handeye.exclude`` {indices}
* ``handeye.solve``
* ``handeye.select_method`` {method}
* ``handeye.export`` {format}
"""
from __future__ import annotations

import logging
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

import cv2
from handeye_studio.core.boards import detect_board
from handeye_studio.core.calibration import solve_all
from handeye_studio.core.dataset import load_dataset, normalize_mode
from handeye_studio.core.export import build_result_payload, write_result
from handeye_studio.data import demo_dataset_dir
from handeye_studio.state import AppState

from .. import paths

log = logging.getLogger("litearm_studio_daemon.handeye")

PREFIX = "handeye."
RESULTS_SUBDIR = "handeye_results"

#: The engine labels quality and per-view status in Chinese (its own UI is
#: Chinese-only). The wire carries stable codes so the studio UI can translate.
_QUALITY_CODES = {"优秀": "excellent", "良好": "good", "可用": "usable", "偏低": "low"}
_VIEW_STATUS = {
    "通过": "pass",
    "未检测": "undetected",
    "已排除": "excluded",
    "角点不足": "low_corners",
    "误差超限": "high_error",
}


def is_handeye_command(method: Any) -> bool:
    return isinstance(method, str) and method.startswith(PREFIX)


def default_results_dir() -> Path:
    return paths.default_data_dir() / RESULTS_SUBDIR


class HandeyeError(Exception):
    """A calibration command was rejected; ``reason`` is a short stable code."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        # `errors.error_to_dict` copies a string `reason` onto the wire error.
        self.reason = reason


class HandeyeSession:
    """One offline calibration workflow; the state survives page reloads."""

    def __init__(self, results_dir: Optional[Path] = None):
        self._lock = threading.RLock()
        self._state = AppState()
        self._source: Optional[str] = None
        self._last_export: Optional[dict[str, Any]] = None
        self._listeners: list[Callable[[dict], None]] = []
        self._results_dir = Path(results_dir) if results_dir else default_results_dir()
        self._handlers = {
            "handeye.status": self._status,
            "handeye.set_mode": self._set_mode,
            "handeye.load_demo": self._load_demo,
            "handeye.load_dataset": self._load_dataset,
            "handeye.set_thresholds": self._set_thresholds,
            "handeye.exclude": self._exclude,
            "handeye.solve": self._solve,
            "handeye.select_method": self._select_method,
            "handeye.export": self._export,
        }

    # ------------------------------------------------------------ listeners
    def add_listener(self, cb: Callable[[dict], None]) -> None:
        self._listeners.append(cb)

    def remove_listener(self, cb: Callable[[dict], None]) -> None:
        try:
            self._listeners.remove(cb)
        except ValueError:
            pass

    def close(self) -> None:
        self._listeners.clear()

    def _emit(self) -> None:
        snapshot = self.snapshot()
        for cb in list(self._listeners):
            try:
                cb(snapshot)
            except Exception:  # noqa: BLE001 - one bad listener must not break a command
                log.warning("手眼标定状态监听器出错 (已忽略)", exc_info=True)

    # ------------------------------------------------------------ commands
    def execute(self, method: str, params: Optional[dict] = None) -> Any:
        handler = self._handlers.get(method)
        if handler is None:
            raise HandeyeError("unknown_command", f"未知命令 {method}")
        p = params if isinstance(params, dict) else {}
        with self._lock:
            return handler(p)

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            state = self._state
            dataset = state.dataset
            views = []
            if dataset is not None:
                for i, sample in enumerate(dataset.samples):
                    obs = state.observations[i] if i < len(state.observations) else None
                    views.append({
                        "index": i,
                        "image": sample.image_name,
                        "nCorners": None if obs is None else int(obs.n_corners),
                        "reprojPx": None if obs is None else float(obs.reproj_px),
                        "status": _VIEW_STATUS.get(state.status(i), "undetected"),
                    })
            counts = {_VIEW_STATUS.get(k, k): int(v)
                      for k, v in state.counts().items()}
            board = state.board
            return {
                "mode": state.mode,
                "dataset": None if dataset is None else {
                    "name": dataset.name,
                    "root": str(dataset.root),
                    "source": self._source,
                    "samples": len(dataset.samples),
                    "width": int(dataset.width),
                    "height": int(dataset.height),
                },
                "board": None if board is None else {
                    "squaresX": int(board.squares_x),
                    "squaresY": int(board.squares_y),
                    "cornerCount": int(board.corner_count),
                },
                "thresholds": {
                    "minCorners": int(state.min_corners),
                    "maxReprojPx": float(state.max_reproj_px),
                },
                "detected": bool(state.detections_done),
                "views": views,
                "counts": counts,
                "included": len(state.included_indices),
                "canSolve": bool(state.can_solve()),
                "result": self._result(),
                "lastExport": self._last_export,
            }

    def image_path(self, index: Any) -> Optional[Path]:
        """Path of the loaded dataset's view image, or ``None``."""
        with self._lock:
            dataset = self._state.dataset
            if dataset is None:
                return None
            try:
                i = int(index)
            except (TypeError, ValueError):
                return None
            if i < 0 or i >= len(dataset.samples):
                return None
            return dataset.samples[i].image_path

    # ------------------------------------------------------------ handlers
    def _status(self, _p: dict) -> dict[str, Any]:
        return self.snapshot()

    def _set_mode(self, p: dict) -> dict[str, Any]:
        mode = normalize_mode(p.get("mode"))
        if mode is None:
            raise HandeyeError("invalid_mode", "未知的标定方式")
        if mode != self._state.mode:
            self._state.reset_for_mode(mode)
            self._source = None
        self._emit()
        return self.snapshot()

    def _load_demo(self, p: dict) -> dict[str, Any]:
        mode = normalize_mode(p.get("mode")) or self._state.mode
        self._load(demo_dataset_dir(mode), source="demo")
        return self.snapshot()

    def _load_dataset(self, p: dict) -> dict[str, Any]:
        raw = p.get("path")
        if not isinstance(raw, str) or not raw.strip():
            raise HandeyeError("invalid_path", "缺少数据集路径")
        self._load(Path(raw).expanduser(), source="path")
        return self.snapshot()

    def _set_thresholds(self, p: dict) -> dict[str, Any]:
        state = self._state
        if "min_corners" in p:
            try:
                min_corners = int(p["min_corners"])
            except (TypeError, ValueError):
                raise HandeyeError("invalid_threshold", "角点阈值必须是整数") from None
            if min_corners < 1:
                raise HandeyeError("invalid_threshold", "角点阈值必须大于 0")
            state.min_corners = min_corners
        if "max_reproj_px" in p:
            try:
                max_reproj = float(p["max_reproj_px"])
            except (TypeError, ValueError):
                raise HandeyeError("invalid_threshold", "重投影阈值必须是数字") from None
            if not max_reproj > 0:
                raise HandeyeError("invalid_threshold", "重投影阈值必须大于 0")
            state.max_reproj_px = max_reproj
        state.invalidate_run()
        self._emit()
        return self.snapshot()

    def _exclude(self, p: dict) -> dict[str, Any]:
        indices = p.get("indices")
        if not isinstance(indices, list):
            raise HandeyeError("invalid_indices", "indices 需要是数组")
        total = len(self._state.observations)
        excluded = set()
        for value in indices:
            if isinstance(value, bool) or not isinstance(value, int):
                raise HandeyeError("invalid_indices", "视角序号必须是整数")
            if value < 0 or value >= total:
                raise HandeyeError("invalid_indices", f"视角序号越界：{value}")
            excluded.add(value)
        self._state.manual_excluded = excluded
        self._state.invalidate_run()
        self._emit()
        return self.snapshot()

    def _solve(self, _p: dict) -> dict[str, Any]:
        state = self._state
        if state.dataset is None:
            raise HandeyeError("no_dataset", "请先载入数据集")
        if not state.can_solve():
            raise HandeyeError("not_enough_views", "至少需要 3 组有效视角才能求解")
        poses, observations, _indices = state.included_poses_and_observations()
        try:
            run = solve_all(poses, observations, state.mode)
        except Exception as exc:  # noqa: BLE001 - engine failure becomes a command error
            raise HandeyeError("solve_failed", str(exc)) from exc
        state.run = run
        state.selected_method = run.best_method
        self._emit()
        return self.snapshot()

    def _select_method(self, p: dict) -> dict[str, Any]:
        state = self._state
        if state.run is None:
            raise HandeyeError("no_result", "还没有求解结果")
        method = str(p.get("method") or "").upper()
        if method not in state.run.solutions:
            raise HandeyeError("unknown_method", f"没有该方法的结果：{method}")
        state.selected_method = method
        self._emit()
        return self.snapshot()

    def _export(self, p: dict) -> dict[str, Any]:
        state = self._state
        if state.run is None:
            raise HandeyeError("no_result", "还没有可导出的标定结果")
        fmt = str(p.get("format") or "json").lower()
        ext = "yaml" if fmt in ("yaml", "yml") else "json"
        method = state.selected_method or state.run.best_method
        solution = state.run.get(method)
        try:
            payload = build_result_payload(state, solution)
        except Exception as exc:  # noqa: BLE001
            raise HandeyeError("export_failed", str(exc)) from exc
        stamp = time.strftime("%Y%m%d_%H%M%S")
        try:
            self._results_dir.mkdir(parents=True, exist_ok=True)
            base = f"handeye_{state.mode}_{method.lower()}_{stamp}"
            path = self._results_dir / f"{base}.{ext}"
            suffix = 1
            while path.exists():
                path = self._results_dir / f"{base}_{suffix}.{ext}"
                suffix += 1
            written = write_result(path, payload)
        except OSError as exc:
            raise HandeyeError("write_failed", str(exc)) from exc
        result = {"format": ext, "path": str(written)}
        self._last_export = result
        self._emit()
        return result

    # ------------------------------------------------------------ internals
    def _load(self, path: Path, *, source: str) -> None:
        try:
            dataset = load_dataset(path, fallback_mode=self._state.mode)
        except Exception as exc:  # noqa: BLE001 - missing/invalid folder is a user error
            raise HandeyeError("load_failed", str(exc)) from exc
        if dataset.board is None:
            raise HandeyeError("missing_board", "数据集缺少标定板参数")
        if not dataset.has_intrinsics:
            raise HandeyeError("missing_intrinsics", "数据集缺少相机内参")
        mode = dataset.mode or self._state.mode
        self._state.reset_for_mode(mode)
        self._state.attach_dataset(dataset)
        self._source = source
        self._last_export = None
        self._detect()
        self._emit()

    def _detect(self) -> None:
        state = self._state
        dataset = state.dataset
        if dataset is None or state.K is None or state.dist is None:
            return
        observations = []
        for sample in dataset.samples:
            image = cv2.imread(str(sample.image_path))
            obs = None
            if image is not None and image.shape[:2] == (dataset.height, dataset.width):
                spec = dataset.board if dataset.board and dataset.board.legacy_pattern else None
                try:
                    obs = detect_board(image, spec, state.K, state.dist, min_corners=4)
                except Exception:  # noqa: BLE001 - an unreadable frame is just undetected
                    obs = None
                if obs is not None and dataset.board is not None and obs.board != dataset.board:
                    obs = None
            observations.append(obs)
        state.observations = observations
        state.detections_done = True
        state.invalidate_run()

    def _result(self) -> Optional[dict[str, Any]]:
        state = self._state
        if state.run is None:
            return None
        method = state.selected_method or state.run.best_method
        solution = state.run.get(method)
        try:
            payload = build_result_payload(state, solution)
        except Exception:  # noqa: BLE001 - a partial state just has no payload yet
            return None
        transforms = [
            {
                "name": name,
                "matrix": payload["transforms"][name]["matrix"],
                "summary": payload["transforms"][name]["summary"],
            }
            for name in payload["transform_order"]
        ]
        methods = [
            {
                "method": row["method"],
                "medianMm": float(row["median_mm"]),
                "medianDeg": float(row["median_deg"]),
                "maxMm": float(row["max_mm"]),
                "maxDeg": float(row["max_deg"]),
                "zSpreadMm": float(row["z_spread_mm"]),
                "quality": _QUALITY_CODES.get(row["quality"], "low"),
            }
            for row in payload["methods"]
        ]
        return {
            "bestMethod": state.run.best_method,
            "selectedMethod": solution.method,
            "quality": _QUALITY_CODES.get(payload["quality"], "low"),
            "methods": methods,
            "metrics": payload["metrics"],
            "poseDiversity": payload["pose_diversity"],
            "transforms": transforms,
            "poses": [
                {
                    "image": row["image"],
                    "residualMm": float(row["residual_mm"]),
                    "residualDeg": float(row["residual_deg"]),
                }
                for row in payload["poses"]
            ],
        }
