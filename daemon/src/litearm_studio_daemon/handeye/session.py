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
* ``handeye.camera.start`` {backend, path, width, height, fps}
* ``handeye.camera.stop``
* ``handeye.intrinsics.capture`` / ``undo`` / ``clear`` / ``solve`` / ``apply`` / ``reset``
* ``handeye.capture.start`` / ``pose`` / ``take`` / ``undo`` / ``finish`` / ``reset``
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
from handeye_studio.core.boards import (
    BoardSpec, detect_board, detect_board_points, draw_overlay, render_board_image,
)
from handeye_studio.core.calibration import pose_diversity, solve_all
from handeye_studio.core.dataset import load_dataset, normalize_mode, parse_intrinsics
from handeye_studio.core.export import build_result_payload, write_result
from handeye_studio.core.intrinsics import (
    build_intrinsics_payload, calibrate_camera_intrinsics,
    camera_identity_matches, default_intrinsics_dir, list_saved_intrinsics,
    load_saved_intrinsics, match_saved, save_intrinsics_payload, uvc_identity,
    validate_model,
)
from handeye_studio.core.geometry import make_T, rpy_to_R
from handeye_studio.data import demo_dataset_dir
from handeye_studio.state import AppState

from .. import paths
from . import camera as camera_stream
from . import probe

log = logging.getLogger("litearm_studio_daemon.handeye")

RESULTS_SUBDIR = "handeye_results"
BOARD_PDF = Path(__file__).resolve().parent / "assets" / "ChArUco_A4_7x5.pdf"
CALIBRATION_MIN_CORNERS = 8
CALIBRATION_MIN_VIEWS = 5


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
_DIVERSITY_CODES = {"充分": "sufficient", "一般": "moderate", "偏低": "low"}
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
        self._camera: Optional[camera_stream.CameraStream] = None
        self._calibration: dict[str, Any] = self._empty_calibration()
        self._capture: Optional[dict[str, Any]] = None
        self._detect_issues: list[str] = []
        self._listeners: list[Callable[[dict], None]] = []
        self._results_dir = Path(results_dir) if results_dir else default_results_dir()
        self._handlers = {
            "handeye.status": self._status,
            "handeye.set_mode": self._set_mode,
            "handeye.load_demo": self._load_demo,
            "handeye.load_dataset": self._load_dataset,
            "handeye.set_thresholds": self._set_thresholds,
            "handeye.exclude": self._exclude,
            "handeye.redetect": self._redetect,
            "handeye.solve": self._solve,
            "handeye.select_method": self._select_method,
            "handeye.export": self._export,
            "handeye.scan_cameras": self._scan_cameras,
            "handeye.use_camera_intrinsics": self._use_camera_intrinsics,
            "handeye.import_intrinsics": self._import_intrinsics,
            "handeye.camera.start": self._camera_start,
            "handeye.camera.stop": self._camera_stop,
            "handeye.intrinsics.capture": self._intrinsics_capture,
            "handeye.intrinsics.undo": self._intrinsics_undo,
            "handeye.intrinsics.clear": self._intrinsics_clear,
            "handeye.intrinsics.solve": self._intrinsics_solve,
            "handeye.intrinsics.apply": self._intrinsics_apply,
            "handeye.intrinsics.reset": self._intrinsics_reset,
            "handeye.capture.start": self._capture_start,
            "handeye.capture.pose": self._capture_pose,
            "handeye.capture.take": self._capture_take,
            "handeye.capture.undo": self._capture_undo,
            "handeye.capture.finish": self._capture_finish,
            "handeye.capture.reset": self._capture_reset,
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
        self._stop_camera_stream()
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
                        "poseMm": [
                            float(v * 1000.0) for v in sample.T_base_flange[:3, 3]
                        ],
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
                    "warnings": [str(w) for w in dataset.warnings] + list(self._detect_issues),
                },
                "board": None if board is None else _board_info(board),
                "defaultBoard": _board_info(BoardSpec()),
                "intrinsics": self._intrinsics_info(),
                "intrinsicsCalibration": self._calibration_info(),
                "capture": self._capture_info(),
                "diversity": self._diversity_info(),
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

    def image_overlay_jpeg(self, index: Any) -> Optional[bytes]:
        with self._lock:
            state = self._state
            dataset = state.dataset
            if dataset is None:
                return None
            try:
                i = int(index)
            except (TypeError, ValueError):
                return None
            if i < 0 or i >= len(dataset.samples):
                return None
            path = dataset.samples[i].image_path
            obs = state.observations[i] if i < len(state.observations) else None
            K, dist = state.K, state.dist
        image = cv2.imread(str(path))
        if image is None:
            return None
        if obs is not None and K is not None and dist is not None:
            try:
                image = draw_overlay(image, obs, K, dist)
            except Exception:  # noqa: BLE001 - an overlay failure still leaves the image
                pass
        ok, encoded = cv2.imencode(
            ".jpg", image, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
        return encoded.tobytes() if ok else None

    def board_pdf_path(self) -> Path:
        return BOARD_PDF

    def board_preview_png(self) -> bytes:
        image = render_board_image(BoardSpec(), dpi=220, margin_mm=8, max_size_px=520)
        ok, encoded = cv2.imencode(".png", image)
        if not ok:
            raise RuntimeError("无法生成标定板预览")
        return encoded.tobytes()

    def capture_image_jpeg(self, index: Any) -> Optional[bytes]:
        with self._lock:
            capture = self._capture
            session = capture.get("session") if isinstance(capture, dict) else None
            if session is None:
                return None
            try:
                i = int(index)
            except (TypeError, ValueError):
                return None
            if i < 0 or i >= len(session.captures):
                return None
            path = session.captures[i].image_path
        image = cv2.imread(str(path))
        if image is None:
            return None
        ok, encoded = cv2.imencode(
            ".jpg", image, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
        return encoded.tobytes() if ok else None

    def camera_status(self) -> dict[str, Any]:
        with self._lock:
            stream = self._camera
        if stream is None:
            return {"connected": False, "error": "", "camera": None, "detection": None}
        return stream.status()

    def camera_frame(self, overlay: bool = True) -> Optional[bytes]:
        with self._lock:
            stream = self._camera
        if stream is None:
            return None
        return stream.frame_jpeg(overlay=overlay)

    def calibration_view_image(self, index: Any) -> Optional[bytes]:
        with self._lock:
            views = self._calibration["views"]
            try:
                i = int(index)
            except (TypeError, ValueError):
                return None
            if i < 0 or i >= len(views):
                return None
            image = views[i]["image"].copy()
        ok, encoded = cv2.imencode(
            ".jpg", image, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
        return encoded.tobytes() if ok else None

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
            self._detect_issues = []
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

    def _redetect(self, _p: dict) -> dict[str, Any]:
        state = self._state
        if state.dataset is None:
            raise HandeyeError("no_dataset", "请先载入数据集")
        if state.K is None or state.dist is None:
            raise HandeyeError("missing_intrinsics", "请先读取相机内参或导入内参文件")
        self._detect()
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

        if self._camera is not None and self._camera.is_active():
            return {"cameras": [], "errors": ["相机正在用于内参标定，请先关闭相机。"]}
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

    def _camera_start(self, p: dict) -> dict[str, Any]:
        if self._calibration["views"]:
            raise HandeyeError("calibration_busy", "已有标定图像，不能更换相机")
        if self._capture is not None:
            session = self._capture.get("session")
            if session is not None and session.count > 0:
                raise HandeyeError("capture_busy", "已有采集数据，不能更换相机")
            self._capture = None
        backend = str(p.get("backend") or "")
        path = str(p.get("path") or "")
        try:
            width = int(p.get("width"))
            height = int(p.get("height"))
            fps = int(p.get("fps", 30))
        except (TypeError, ValueError):
            raise HandeyeError("invalid_camera", "相机参数无效") from None
        if (backend not in ("realsense", "orbbec", "uvc") or not path
                or min(width, height, fps) <= 0):
            raise HandeyeError("invalid_camera", "相机参数无效")
        self._stop_camera_stream()
        stream = camera_stream.CameraStream(backend, path, width, height, fps)
        try:
            info = stream.start()
        except Exception as exc:  # noqa: BLE001 - any open failure is a user-facing error
            stream.stop()
            raise HandeyeError("camera_open_failed", str(exc)) from exc
        self._camera = stream
        self._calibration = self._empty_calibration()
        self._calibration["camera"] = info
        self._emit()
        return self.snapshot()

    def _camera_stop(self, _p: dict) -> dict[str, Any]:
        self._stop_camera_stream()
        return self.snapshot()

    def _intrinsics_capture(self, _p: dict) -> dict[str, Any]:
        stream = self._camera
        if stream is None:
            raise HandeyeError("camera_not_connected", "相机尚未连接")
        frame = stream.latest_frame()
        if frame is None:
            detail = str(stream.status().get("error") or "相机尚未返回画面")
            raise HandeyeError("camera_not_connected", detail)
        views = self._calibration["views"]
        board = self._calibration["board"]
        try:
            corr = detect_board_points(
                frame, board, min_corners=CALIBRATION_MIN_CORNERS)
        except Exception:
            corr = None
        if corr is None:
            raise HandeyeError("board_not_detected", "未检测到至少 8 个角点，拒绝采集")
        views.append({"image": frame, "corr": corr})
        if board is None:
            self._calibration["board"] = corr.board
            stream.set_detect_spec(corr.board)
        self._calibration["result"] = None
        self._calibration["payload"] = None
        self._emit()
        return self.snapshot()

    def _intrinsics_undo(self, _p: dict) -> dict[str, Any]:
        views = self._calibration["views"]
        if views:
            views.pop()
            self._calibration["result"] = None
            self._calibration["payload"] = None
            if not views:
                self._calibration["board"] = None
                if self._camera is not None:
                    self._camera.set_detect_spec(None)
            self._emit()
        return self.snapshot()

    def _intrinsics_clear(self, _p: dict) -> dict[str, Any]:
        if self._calibration["views"]:
            self._clear_calibration_views()
            self._emit()
        return self.snapshot()

    def _intrinsics_solve(self, p: dict) -> dict[str, Any]:
        views = self._calibration["views"]
        if len(views) < CALIBRATION_MIN_VIEWS:
            raise HandeyeError("intrinsics_not_enough_views", "至少需要 5 张标定图像")
        fix_k3 = bool(p.get("fix_k3", True))
        image = views[0]["image"]
        image_size = (int(image.shape[1]), int(image.shape[0]))
        try:
            result = calibrate_camera_intrinsics(
                [v["corr"] for v in views], image_size, fix_k3=fix_k3)
        except Exception as exc:  # noqa: BLE001
            raise HandeyeError("solve_failed", str(exc)) from exc
        info: Optional[camera_stream.CameraInfo] = self._calibration.get("camera")
        payload = build_intrinsics_payload(
            result,
            camera_name=info.name if info is not None else "",
            camera_path=info.serial if info is not None else "",
            board=self._calibration["board"],
        )
        self._calibration["result"] = result
        self._calibration["payload"] = payload
        self._calibration["fix_k3"] = fix_k3
        self._emit()
        return self.snapshot()

    def _intrinsics_apply(self, _p: dict) -> dict[str, Any]:
        result = self._calibration["result"]
        source_payload = self._calibration["payload"]
        info: Optional[camera_stream.CameraInfo] = self._calibration.get("camera")
        if result is None or source_payload is None or info is None:
            raise HandeyeError("no_result", "还没有可应用的内参求解结果")
        payload = dict(source_payload)
        payload["camera"] = {
            **source_payload.get("camera", {}),
            "name": info.name,
            "path": info.serial,
            "backend": info.backend,
        }
        if info.backend == "uvc":
            payload["camera"]["uvc_id"] = uvc_identity(info.serial)
        try:
            written = save_intrinsics_payload(
                self._intrinsics_root(), payload,
                camera_name=info.name, width=result.width, height=result.height)
        except Exception as exc:  # noqa: BLE001
            raise HandeyeError("intrinsics_save_failed", str(exc)) from exc
        meta = {
            "backend": info.backend,
            "name": info.name,
            "path": info.serial,
            "file": str(written),
        }
        applied = False
        warning: Optional[str] = None
        try:
            self._apply_intrinsics(
                result.K, result.dist, result.width, result.height,
                source="calibrated", meta=meta, rms=result.rms_px)
            applied = True
        except HandeyeError as exc:
            warning = str(exc)
        self._calibration = self._empty_calibration()
        self._stop_camera_stream()
        self._emit()
        return {
            "snapshot": self.snapshot(),
            "path": str(written),
            "applied": applied,
            "warning": warning,
        }

    def _intrinsics_reset(self, _p: dict) -> dict[str, Any]:
        self._calibration = self._empty_calibration()
        self._stop_camera_stream()
        self._emit()
        return self.snapshot()

    def _capture_start(self, p: dict) -> dict[str, Any]:
        if self._calibration["views"]:
            raise HandeyeError("calibration_busy", "已有标定图像，不能更换相机")
        if self._capture is not None:
            session = self._capture.get("session")
            if session is not None and session.count > 0:
                raise HandeyeError("capture_busy", "已有采集数据，不能更换相机")
        backend = str(p.get("backend") or "")
        path = str(p.get("path") or "")
        try:
            width = int(p.get("width"))
            height = int(p.get("height"))
            fps = int(p.get("fps", 30))
        except (TypeError, ValueError):
            raise HandeyeError("invalid_camera", "相机参数无效") from None
        if (backend not in ("realsense", "orbbec", "uvc") or not path
                or min(width, height, fps) <= 0):
            raise HandeyeError("invalid_camera", "相机参数无效")
        self._stop_camera_stream()
        self._calibration = self._empty_calibration()
        self._capture = None
        stream = camera_stream.CameraStream(
            backend, path, width, height, fps, purpose="capture")
        try:
            info = stream.start()
        except Exception as exc:  # noqa: BLE001
            stream.stop()
            raise HandeyeError("camera_open_failed", str(exc)) from exc
        software = self._capture_software_intrinsics(backend, path, width, height)
        if software is not None and (info.width, info.height) != (width, height):
            software = None
        warning: Optional[str] = None
        K: Optional[np.ndarray] = None
        dist: Optional[np.ndarray] = None
        model = "user"
        coeffs: list[float] = []
        if software is not None:
            K, dist = software
            coeffs = [float(v) for v in dist]
        elif (backend in ("realsense", "orbbec") and info.K is not None
              and info.dist is not None and not info.warning):
            K = np.asarray(info.K, dtype=float)
            dist = np.asarray(info.dist, dtype=float).reshape(-1)
            model = info.model or "user"
            coeffs = [float(v) for v in (info.coeffs
                                         if info.coeffs is not None else dist)]
        else:
            warning = info.warning or "相机需要有效的内参：请先标定或导入匹配的内参文件"
        stream.configure_capture(K, dist, warning)
        mode = self._state.mode
        folder = self._unique_capture_folder(
            self._intrinsics_root() / "captures"
            / f"{mode}_{time.strftime('%Y%m%d_%H%M%S')}")
        camera_intrinsics = None
        if K is not None and dist is not None:
            try:
                from handeye_studio.core.hardware import CameraIntrinsics
                camera_intrinsics = CameraIntrinsics(
                    serial=info.serial, name=info.name,
                    width=int(info.width), height=int(info.height),
                    fps=int(info.fps),
                    fx=float(K[0, 0]), fy=float(K[1, 1]),
                    cx=float(K[0, 2]), cy=float(K[1, 2]),
                    model=model, coeffs=coeffs, K=K, dist=dist,
                    warning=None)
            except Exception as exc:  # noqa: BLE001
                stream.stop()
                raise HandeyeError("camera_open_failed",
                                   f"相机内参不可用：{exc}") from exc
        self._camera = stream
        self._capture = {
            "session": None,
            "mode": mode,
            "board": None,
            "folder": folder,
            "K": K,
            "dist": dist,
            "info": info,
            "camera_intrinsics": camera_intrinsics,
            "warning": warning,
            "last_pose_T": None,
            "last_pose_at": 0.0,
        }
        self._emit()
        return self.snapshot()

    def _capture_pose(self, p: dict) -> None:
        pose = self._parse_pose(p.get("pose"))
        capture = self._capture
        if capture is not None:
            capture["last_pose_T"] = make_T(rpy_to_R(pose[3:6]), pose[:3])
            capture["last_pose_at"] = time.monotonic()
        return None

    def _capture_take(self, p: dict) -> dict[str, Any]:
        capture = self._capture
        stream = self._camera
        if capture is None or stream is None:
            raise HandeyeError("camera_not_connected", "相机尚未连接")
        pose = self._parse_pose(p.get("pose"))
        if (capture["K"] is None or capture["dist"] is None
                or capture["camera_intrinsics"] is None):
            raise HandeyeError("missing_intrinsics",
                               "相机需要有效的内参：请先标定或导入匹配的内参文件")
        T = make_T(rpy_to_R(pose[3:6]), pose[:3])
        last_T = capture.get("last_pose_T")
        last_at = float(capture.get("last_pose_at") or 0.0)
        if last_T is not None and time.monotonic() - last_at <= 2.0:
            dt = float(np.linalg.norm(np.asarray(pose[:3]) - last_T[:3, 3]))
            dR = rpy_to_R(pose[3:6]).T @ last_T[:3, :3]
            cos_angle = float(np.clip((np.trace(dR) - 1.0) / 2.0, -1.0, 1.0))
            angle = float(np.degrees(np.arccos(cos_angle)))
            if dt > 0.003 or angle > 0.35:
                raise HandeyeError("capture_rejected", "机械臂仍在移动，请停稳后重试")
        frame = stream.latest_frame()
        if frame is None:
            raise HandeyeError(
                "camera_not_connected",
                str(stream.status().get("error") or "相机尚未返回画面"))
        min_corners = int(self._state.min_corners)
        max_reproj = float(self._state.max_reproj_px)
        try:
            obs = detect_board(
                frame, capture["board"], capture["K"], capture["dist"],
                min_corners=min_corners)
        except Exception:
            obs = None
        if obs is None:
            raise HandeyeError(
                "board_not_detected",
                f"未检测到满足 {min_corners} 角点的标定板，拒绝采集")
        if obs.reproj_px > max_reproj:
            raise HandeyeError(
                "capture_rejected",
                f"重投影 {obs.reproj_px:.2f} px 超过阈值，拒绝采集")
        try:
            if capture["session"] is None:
                from handeye_studio.core.capture import CaptureSession
                board_spec = obs.board
                capture["session"] = CaptureSession(
                    capture["folder"], capture["mode"], board_spec,
                    capture["camera_intrinsics"])
                capture["board"] = board_spec
                stream.set_detect_spec(board_spec)
            capture["session"].add(frame, pose, T, obs)
        except Exception as exc:  # noqa: BLE001
            raise HandeyeError("capture_failed", str(exc)) from exc
        capture["last_pose_T"] = T
        capture["last_pose_at"] = time.monotonic()
        self._emit()
        return self.snapshot()

    def _capture_undo(self, _p: dict) -> dict[str, Any]:
        capture = self._capture
        session = capture.get("session") if isinstance(capture, dict) else None
        if session is not None and session.count > 0:
            session.undo_last()
            self._emit()
        return self.snapshot()

    def _capture_finish(self, _p: dict) -> dict[str, Any]:
        capture = self._capture
        session = capture.get("session") if isinstance(capture, dict) else None
        if capture is None or session is None or session.count < 3:
            raise HandeyeError("capture_not_enough", "至少需要 3 组采集数据")
        try:
            session.finalize()
        except Exception as exc:  # noqa: BLE001
            raise HandeyeError("capture_failed", str(exc)) from exc
        folder = session.folder
        self._capture = None
        self._stop_camera_stream()
        self._load(folder, source="path")
        return self.snapshot()

    def _capture_reset(self, _p: dict) -> dict[str, Any]:
        self._capture = None
        self._stop_camera_stream()
        self._emit()
        return self.snapshot()

    # ------------------------------------------------------------ internals
    @staticmethod
    def _parse_pose(value: Any) -> list[float]:
        if not isinstance(value, (list, tuple)) or len(value) != 6:
            raise HandeyeError("invalid_pose", "末端位姿必须是 6 个数字")
        try:
            pose = [float(v) for v in value]
        except (TypeError, ValueError):
            raise HandeyeError("invalid_pose", "末端位姿必须是 6 个数字") from None
        if not np.isfinite(pose).all():
            raise HandeyeError("invalid_pose", "末端位姿包含非有限值")
        return pose

    def _capture_software_intrinsics(
        self, backend: str, path: str, width: int, height: int,
    ) -> Optional[tuple[np.ndarray, np.ndarray]]:
        if self._state.K is None or self._state.dist is None:
            return None
        intr = self._intrinsics or {}
        if (intr.get("width"), intr.get("height")) != (width, height):
            return None
        meta = intr.get("meta") or {}
        source = str(intr.get("source") or "")
        has_identity = bool(
            meta.get("path") or meta.get("serial") or meta.get("device"))
        identity_ok = camera_identity_matches(meta, backend, path)
        if backend == "uvc":
            if not (identity_ok or (source == "json" and not has_identity)):
                return None
        elif source == "factory" or not identity_ok:
            return None
        return (
            np.asarray(self._state.K, dtype=float).copy(),
            np.asarray(self._state.dist, dtype=float).reshape(-1).copy(),
        )

    @staticmethod
    def _unique_capture_folder(base: Path) -> Path:
        candidate = base
        suffix = 1
        while candidate.exists():
            candidate = base.with_name(f"{base.name}_{suffix}")
            suffix += 1
        return candidate

    def _capture_info(self) -> Optional[dict[str, Any]]:
        capture = self._capture
        if capture is None:
            return None
        session = capture.get("session")
        captures: list[dict[str, Any]] = []
        diversity = None
        if session is not None:
            captures = [
                {
                    "index": r.index,
                    "image": r.image_name,
                    "nCorners": int(r.n_corners),
                    "reprojPx": float(r.reproj_px),
                }
                for r in session.captures
            ]
            if len(session.captures) >= 2:
                d = pose_diversity([r.T_base_flange for r in session.captures])
                diversity = {
                    "level": _DIVERSITY_CODES.get(d.level, "low"),
                    "medianDeg": float(d.median_deg),
                    "maxDeg": float(d.max_deg),
                    "spanMm": float(d.span_mm),
                }
        return {
            "active": True,
            "mode": capture["mode"],
            "folder": str(capture["folder"]) if capture.get("folder") else None,
            "board": _board_info(capture["board"]) if capture.get("board") else None,
            "captures": captures,
            "diversity": diversity,
            "warning": capture.get("warning"),
        }

    @staticmethod
    def _empty_calibration() -> dict[str, Any]:
        return {
            "views": [], "board": None, "result": None, "payload": None,
            "camera": None, "fix_k3": True,
        }

    def _clear_calibration_views(self) -> None:
        self._calibration["views"].clear()
        self._calibration["board"] = None
        self._calibration["result"] = None
        self._calibration["payload"] = None
        if self._camera is not None:
            self._camera.set_detect_spec(None)

    def _stop_camera_stream(self) -> None:
        stream, self._camera = self._camera, None
        if stream is not None:
            try:
                stream.stop()
            except Exception:  # noqa: BLE001
                log.warning("停止相机视频流失败", exc_info=True)

    def _calibration_info(self) -> dict[str, Any]:
        views = self._calibration["views"]
        board = self._calibration["board"]
        result = self._calibration["result"]
        result_info = None
        if result is not None:
            dist = np.asarray(result.dist, dtype=float).reshape(-1)
            result_info = {
                "matrix": np.asarray(result.K, dtype=float).tolist(),
                "distortion": [float(v) for v in dist],
                "width": int(result.width),
                "height": int(result.height),
                "rmsPx": float(result.rms_px),
                "quality": _QUALITY_CODES.get(result.quality, "low"),
                "perViewErrors": [float(v) for v in result.per_view_errors],
                "views": int(result.n_views),
                "fixK3": bool(self._calibration.get("fix_k3", True)),
                "distortionWarning": bool(
                    dist.size and float(np.max(np.abs(dist))) > 1.0),
            }
        return {
            "views": [
                {
                    "index": i,
                    "nCorners": int(v["corr"].n_corners),
                    "cornerCount": int(v["corr"].board.corner_count),
                    "layoutName": v["corr"].board.layout_name,
                }
                for i, v in enumerate(views)
            ],
            "board": _board_info(board) if board is not None else None,
            "result": result_info,
        }

    def _diversity_info(self) -> Optional[dict[str, Any]]:
        state = self._state
        if state.dataset is None:
            return None
        poses, _obs, _idx = state.included_poses_and_observations()
        if len(poses) < 2:
            return None
        diversity = pose_diversity(poses)
        return {
            "level": _DIVERSITY_CODES.get(diversity.level, "low"),
            "medianDeg": float(diversity.median_deg),
            "maxDeg": float(diversity.max_deg),
            "spanMm": float(diversity.span_mm),
        }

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
        self._detect_issues = []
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
        mismatched = 0
        wrong_layout = 0
        for sample in dataset.samples:
            image = cv2.imread(str(sample.image_path))
            obs = None
            if image is None:
                pass
            elif image.shape[:2] != (dataset.height, dataset.width):
                mismatched += 1
            else:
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
                    wrong_layout += 1
                    obs = None
            observations.append(obs)
        issues = []
        if mismatched:
            issues.append(
                f"已跳过 {mismatched} 张分辨率不符的图像，要求 "
                f"{dataset.width} × {dataset.height} px。")
        if wrong_layout:
            issues.append(
                f"已跳过 {wrong_layout} 张板型不符的图像，本组使用 "
                f"{dataset.board.layout_name}。")
        self._detect_issues = issues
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
        poses, _obs, _idx = state.included_poses_and_observations()
        diversity = pose_diversity(poses)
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
            "poseDiversity": {
                **payload["pose_diversity"],
                "level": _DIVERSITY_CODES.get(diversity.level, "low"),
            },
            "transforms": transforms,
            "poses": [
                {
                    "image": row["image"],
                    "residualMm": float(row["residual_mm"]),
                    "residualDeg": float(row["residual_deg"]),
                    "TBaseFlange": row["T_base_flange"],
                }
                for row in payload["poses"]
            ],
        }
