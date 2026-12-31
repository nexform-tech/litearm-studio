"""Hand-eye calibration session (datasets, board, camera intrinsics, solving).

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
* ``handeye.scan_cameras``
* ``handeye.use_camera_intrinsics`` {backend, path, width, height}
* ``handeye.import_intrinsics`` {path}
"""
from __future__ import annotations

import json
import logging
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

import cv2
import numpy as np
import yaml
from handeye_studio.core.boards import BoardSpec, detect_board, render_board_image
from handeye_studio.core.calibration import solve_all
from handeye_studio.core.dataset import load_dataset, normalize_mode, parse_intrinsics
from handeye_studio.core.export import build_result_payload, write_result
from handeye_studio.core.intrinsics import (
    camera_identity_matches, default_intrinsics_dir, list_saved_intrinsics,
    load_saved_intrinsics, match_saved, validate_model,
)
from handeye_studio.data import demo_dataset_dir
from handeye_studio.state import AppState

from .. import paths
from . import probe

log = logging.getLogger("litearm_studio_daemon.handeye")

RESULTS_SUBDIR = "handeye_results"
BOARD_PDF = Path(__file__).resolve().parent / "assets" / "ChArUco_A4_7x5.pdf"


def _board_info(board: BoardSpec) -> dict[str, Any]:
    width_m, height_m = board.physical_size_m()
    return {
        "squaresX": int(board.squares_x),
        "squaresY": int(board.squares_y),
        "cornerCount": int(board.corner_count),
        "squareLengthMm": round(board.square_length_m * 1000, 6),
        "markerLengthMm": round(board.marker_length_m * 1000, 6),
        "dictionary": board.dictionary,
        "layoutName": board.layout_name,
        "physicalWidthMm": round(width_m * 1000, 6),
        "physicalHeightMm": round(height_m * 1000, 6),
    }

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
        self._intrinsics: Optional[dict[str, Any]] = None
        self._camera_scan: Optional[dict[str, Any]] = None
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
            "handeye.scan_cameras": self._scan_cameras,
            "handeye.use_camera_intrinsics": self._use_camera_intrinsics,
            "handeye.import_intrinsics": self._import_intrinsics,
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
                    "warnings": [str(w) for w in dataset.warnings],
                },
                "board": None if board is None else _board_info(board),
                "defaultBoard": _board_info(BoardSpec()),
                "intrinsics": self._intrinsics_info(),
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

    def board_pdf_path(self) -> Path:
        return BOARD_PDF

    def board_preview_png(self) -> bytes:
        image = render_board_image(BoardSpec(), dpi=220, margin_mm=8, max_size_px=520)
        ok, encoded = cv2.imencode(".png", image)
        if not ok:
            raise RuntimeError("无法生成标定板预览")
        return encoded.tobytes()

    # ------------------------------------------------------------ handlers
    def _status(self, _p: dict) -> dict[str, Any]:
        return self.snapshot()

    def _set_mode(self, p: dict) -> dict[str, Any]:
        mode = normalize_mode(p.get("mode"))
        if mode is None:
            raise HandeyeError("invalid_mode", "未知的标定方式")
        if mode != self._state.mode:
            self._state.reset_for_mode(mode)
            self._state.board = None
            self._state.K = None
            self._state.dist = None
            self._intrinsics = None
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
        if state.K is None or state.dist is None:
            raise HandeyeError("missing_intrinsics", "请先读取相机内参或导入内参文件")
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

    def _scan_cameras(self, _p: dict) -> dict[str, Any]:
        from handeye_studio.core.hardware import preferred_resolution

        result = probe.scan_cameras(self._intrinsics_root())
        self._camera_scan = result
        cameras = []
        for raw in result.get("cameras", []) if isinstance(result, dict) else []:
            if not isinstance(raw, dict):
                continue
            sizes = raw.get("sizes") if isinstance(raw.get("sizes"), list) else []
            preferred = preferred_resolution([
                (int(s["width"]), int(s["height"]))
                for s in sizes
                if isinstance(s, dict) and s.get("width") and s.get("height")
            ])
            cameras.append({**raw, "preferred": list(preferred) if preferred else None})
        errors = result.get("errors") if isinstance(result, dict) else []
        return {"cameras": cameras, "errors": [str(e) for e in errors or []]}

    def _use_camera_intrinsics(self, p: dict) -> dict[str, Any]:
        backend = str(p.get("backend") or "")
        ident = str(p.get("path") or "")
        try:
            width = int(p.get("width"))
            height = int(p.get("height"))
        except (TypeError, ValueError):
            raise HandeyeError("invalid_intrinsics", "分辨率无效") from None
        if not backend or not ident:
            raise HandeyeError("camera_not_found", "缺少相机信息")
        if not isinstance(self._camera_scan, dict):
            self._scan_cameras({})
        cameras = (self._camera_scan or {}).get("cameras") or []
        camera = next((c for c in cameras if isinstance(c, dict)
                       and c.get("backend") == backend and c.get("path") == ident), None)
        if camera is None:
            raise HandeyeError("camera_not_found", "未找到所选相机，请刷新后重试")
        sizes = camera.get("sizes") if isinstance(camera.get("sizes"), list) else []
        profile = next((s for s in sizes if isinstance(s, dict)
                        and int(s.get("width") or 0) == width
                        and int(s.get("height") or 0) == height), None)
        if profile is None:
            raise HandeyeError("camera_not_found", "未找到所选分辨率，请刷新后重试")
        if profile.get("warning"):
            raise HandeyeError("camera_unavailable", str(profile["warning"]))
        source = str(profile.get("source") or "")
        if source not in ("factory", "saved") or "K" not in profile or "dist" not in profile:
            raise HandeyeError("camera_unavailable", "当前相机和分辨率没有可用内参")
        meta = {
            "backend": camera.get("backend") or backend,
            "name": camera.get("name") or "",
            "path": camera.get("path") or ident,
        }
        if profile.get("file"):
            meta["file"] = profile["file"]
        if profile.get("adaptation"):
            meta["adaptation"] = profile["adaptation"]
        self._apply_intrinsics(profile["K"], profile["dist"], width, height,
                               source=source, meta=meta, rms=profile.get("rms"))
        self._emit()
        return self.snapshot()

    def _import_intrinsics(self, p: dict) -> dict[str, Any]:
        raw = p.get("path")
        if not isinstance(raw, str) or not raw.strip():
            raise HandeyeError("missing_path", "缺少内参文件路径")
        path = Path(raw).expanduser()
        try:
            record = load_saved_intrinsics(path)
        except (OSError, ValueError, TypeError):
            record = None
        try:
            if record is not None:
                K, dist, width, height = record.K, record.dist, record.width, record.height
                meta = {**record.camera_meta(), "file": str(path)}
                rms = record.rms_px
            else:
                K, dist, width, height, meta = self._read_intrinsics_file(path)
                rms = None
        except (OSError, ValueError, TypeError, yaml.YAMLError) as exc:
            raise HandeyeError("invalid_intrinsics", str(exc)) from exc
        self._apply_intrinsics(K, dist, width, height, source="json", meta=meta, rms=rms)
        self._emit()
        return self.snapshot()

    # ------------------------------------------------------------ internals
    def _intrinsics_root(self) -> Path:
        return paths.default_data_dir()

    @staticmethod
    def _read_intrinsics_file(path: Path):
        text = path.read_text(encoding="utf-8")
        if path.suffix.lower() in {".yaml", ".yml"}:
            doc = yaml.safe_load(text)
        else:
            doc = json.loads(text)
        if isinstance(doc, dict) and any(key in doc for key in ("transforms", "methods", "poses")):
            raise ValueError("请导入相机内参文件，不要使用手眼标定结果。")
        K, dist, width, height = parse_intrinsics(doc)
        if K is None or dist is None:
            raise ValueError("文件中没有可识别的相机矩阵 / 畸变系数")
        meta: dict[str, Any] = {"file": str(path)}
        if isinstance(doc, dict) and isinstance(doc.get("camera"), dict):
            camera = doc["camera"]
            meta.update({
                "backend": camera.get("backend"),
                "name": camera.get("name"),
                "path": camera.get("path") or camera.get("serial") or camera.get("device"),
            })
        return K, dist, width, height, meta

    def _apply_intrinsics(self, K, dist, width: int, height: int, *,
                          source: str, meta: Optional[dict[str, Any]] = None,
                          rms: Optional[float] = None) -> None:
        K = np.array(K, dtype=float, copy=True)
        dist = np.array(dist, dtype=float, copy=True).reshape(-1)
        width, height = int(width), int(height)
        try:
            validate_model(K, dist, width, height)
        except ValueError as exc:
            raise HandeyeError("invalid_intrinsics", str(exc)) from exc
        dataset = self._state.dataset
        if dataset is not None:
            if (width, height) != (int(dataset.width), int(dataset.height)):
                raise HandeyeError(
                    "intrinsics_mismatch",
                    f"内参为 {width}×{height}，数据集图像为 {dataset.width}×{dataset.height}，请使用相同分辨率。",
                )
            cam = dataset.camera_meta or {}
            identifier = cam.get("path") or cam.get("serial") or cam.get("device")
            meta_identity = bool(meta and (
                meta.get("path") or meta.get("serial") or meta.get("device")))
            if identifier and meta_identity and not camera_identity_matches(
                    meta, cam.get("backend"), str(identifier)):
                raise HandeyeError("intrinsics_mismatch", "内参记录的相机与数据集不一致，请核对设备。")
        self._state.K = K
        self._state.dist = dist
        self._intrinsics = {"source": source, "meta": meta or {}, "rms": rms,
                            "width": width, "height": height}
        if dataset is not None:
            dataset.K = K
            dataset.dist = dist
            self._detect()

    def _intrinsics_info(self) -> Optional[dict[str, Any]]:
        state = self._state
        if state.K is None or state.dist is None:
            return None
        intr = self._intrinsics or {}
        width = intr.get("width") or (state.dataset.width if state.dataset else 0)
        height = intr.get("height") or (state.dataset.height if state.dataset else 0)
        return {
            "source": str(intr.get("source") or "dataset"),
            "width": int(width),
            "height": int(height),
            "matrix": np.asarray(state.K, dtype=float).tolist(),
            "distortion": [float(v) for v in np.asarray(state.dist, dtype=float).reshape(-1)],
            "meta": dict(intr.get("meta") or {}),
            "rms": intr.get("rms"),
        }

    def _load(self, path: Path, *, source: str) -> None:
        try:
            dataset = load_dataset(path, fallback_mode=self._state.mode)
        except Exception as exc:  # noqa: BLE001 - missing/invalid folder is a user error
            raise HandeyeError("load_failed", str(exc)) from exc
        mode = dataset.mode or self._state.mode
        self._state.reset_for_mode(mode)
        self._state.attach_dataset(dataset)
        self._state.board = dataset.board
        self._state.K = None
        self._state.dist = None
        self._intrinsics = None
        self._source = source
        self._last_export = None
        applied = False
        if dataset.has_intrinsics:
            try:
                self._apply_intrinsics(dataset.K, dataset.dist, dataset.width,
                                       dataset.height, source="dataset",
                                       meta=dataset.camera_meta)
                applied = True
            except HandeyeError as exc:
                dataset.warnings.append(str(exc))
        else:
            cam = dataset.camera_meta or {}
            identifier = cam.get("path") or cam.get("serial") or cam.get("device")
            record = match_saved(
                list_saved_intrinsics(default_intrinsics_dir(self._intrinsics_root())),
                cam.get("backend"), identifier, (dataset.width, dataset.height))
            if record is not None:
                try:
                    self._apply_intrinsics(record.K, record.dist, record.width,
                                           record.height, source="saved",
                                           meta=record.camera_meta(), rms=record.rms_px)
                    applied = True
                except HandeyeError as exc:
                    dataset.warnings.append(str(exc))
        if not applied:
            self._state.K = None
            self._state.dist = None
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
            if obs is not None:
                if dataset.board is None:
                    dataset.board = state.board = obs.board
                    state.min_corners = min(state.min_corners, obs.board.corner_count)
                elif obs.board != dataset.board:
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
