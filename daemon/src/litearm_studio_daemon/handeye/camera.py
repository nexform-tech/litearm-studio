"""Camera stream worker for the hand-eye intrinsics calibration dialog."""
from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Any, Optional

import cv2
import numpy as np
from handeye_studio.core.boards import (
    BoardCorrespondences,
    BoardObservation,
    BoardSpec,
    detect_board,
    detect_board_points,
    draw_correspondences,
    draw_overlay,
)

log = logging.getLogger("litearm_studio_daemon.handeye.camera")

IDLE_TIMEOUT_S = 30.0
OPEN_TIMEOUT_S = 12.0
READ_TIMEOUT_MS = 800
MAX_READ_TIMEOUTS = 6
DETECT_INTERVAL_S = 1.0 / 8.0


class CameraError(RuntimeError):
    pass


@dataclass
class CameraInfo:
    backend: str
    name: str
    serial: str
    width: int
    height: int
    fps: int
    warning: Optional[str] = None
    K: Optional[list[list[float]]] = None
    dist: Optional[list[float]] = None
    model: str = ""
    coeffs: Optional[list[float]] = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "backend": self.backend,
            "name": self.name,
            "serial": self.serial,
            "width": int(self.width),
            "height": int(self.height),
            "fps": int(self.fps),
            "warning": self.warning,
        }


def _empty_detection() -> dict[str, Any]:
    return {
        "detected": False,
        "nCorners": 0,
        "cornerCount": 0,
        "squaresX": 0,
        "squaresY": 0,
        "layoutName": "",
        "reprojPx": None,
    }


def _detection_summary(corr: Optional[BoardCorrespondences]) -> dict[str, Any]:
    if corr is None:
        return _empty_detection()
    board = corr.board
    return {
        "detected": True,
        "nCorners": int(corr.n_corners),
        "cornerCount": int(board.corner_count),
        "squaresX": int(board.squares_x),
        "squaresY": int(board.squares_y),
        "layoutName": board.layout_name,
        "reprojPx": None,
    }


def _capture_detection_summary(obs: Optional[BoardObservation]) -> dict[str, Any]:
    if obs is None:
        return _empty_detection()
    board = obs.board
    return {
        "detected": True,
        "nCorners": int(obs.n_corners),
        "cornerCount": int(board.corner_count),
        "squaresX": int(board.squares_x),
        "squaresY": int(board.squares_y),
        "layoutName": board.layout_name,
        "reprojPx": float(obs.reproj_px),
    }


def open_camera(backend: str, path: str, width: int, height: int, fps: int):
    try:
        from handeye_studio.core import hardware
    except Exception as exc:  # noqa: BLE001 - hardware imports Linux-only modules
        raise CameraError(f"当前平台不支持相机视频流（{exc}）") from exc
    if backend == "realsense":
        camera = hardware.RealSenseCamera()
        try:
            info = camera.start(path, int(width), int(height), int(fps))
        except Exception:
            camera.stop()
            raise
        return camera, CameraInfo(
            "realsense", str(info.name), str(info.serial),
            int(info.width), int(info.height), int(info.fps), info.warning,
            np.asarray(info.K, dtype=float).tolist(),
            [float(v) for v in np.asarray(info.dist, dtype=float).reshape(-1)],
            str(info.model or ""), [float(v) for v in info.coeffs])
    if backend == "orbbec":
        camera = hardware.OrbbecCamera()
        try:
            info = camera.start(path, int(width), int(height), int(fps))
        except Exception:
            camera.stop()
            raise
        return camera, CameraInfo(
            "orbbec", str(info.name), str(info.serial),
            int(info.width), int(info.height), int(info.fps), info.warning,
            np.asarray(info.K, dtype=float).tolist(),
            [float(v) for v in np.asarray(info.dist, dtype=float).reshape(-1)],
            str(info.model or ""), [float(v) for v in info.coeffs])
    if backend == "uvc":
        camera = hardware.UvcCamera()
        try:
            stream = camera.start(path, int(width), int(height), int(fps))
        except Exception:
            camera.stop()
            raise
        return camera, CameraInfo(
            "uvc", str(stream.name), str(stream.path),
            int(stream.width), int(stream.height), int(stream.fps))
    raise CameraError(f"未知相机后端：{backend}")


class CameraStream:
    """Own one camera pipeline off the daemon command thread."""

    def __init__(self, backend: str, path: str, width: int, height: int, fps: int,
                 *, purpose: str = "intrinsics"):
        self.backend = backend
        self.path = path
        self.width = int(width)
        self.height = int(height)
        self.fps = int(fps)
        self.purpose = purpose
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._opened = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._camera: Any = None
        self._info: Optional[CameraInfo] = None
        self._opened_error: Optional[str] = None
        self._error = ""
        self._connected = False
        self._frame: Optional[np.ndarray] = None
        self._frame_time = 0.0
        self._corr: Optional[BoardCorrespondences | BoardObservation] = None
        self._detect_spec: Optional[BoardSpec] = None
        self._detection = _empty_detection()
        self._measured_fps = 0.0
        self._last_access = time.monotonic()
        self._K: Optional[np.ndarray] = None
        self._dist: Optional[np.ndarray] = None
        self._warning_override: Optional[str] = None

    @property
    def info(self) -> Optional[CameraInfo]:
        with self._lock:
            return self._info

    def is_active(self) -> bool:
        with self._lock:
            return bool(self._connected) or (
                self._thread is not None and self._thread.is_alive())

    def touch(self) -> None:
        self._last_access = time.monotonic()

    def set_detect_spec(self, spec: Optional[BoardSpec]) -> None:
        with self._lock:
            self._detect_spec = spec

    def configure_capture(self, K: Optional[np.ndarray], dist: Optional[np.ndarray],
                          warning: Optional[str] = None) -> None:
        with self._lock:
            self._K = None if K is None else np.asarray(K, dtype=float).copy()
            self._dist = None if dist is None else np.asarray(dist, dtype=float).copy()
            self._warning_override = warning
            self._corr = None
            self._detection = _empty_detection()

    def start(self) -> CameraInfo:
        self._last_access = time.monotonic()
        self._thread = threading.Thread(
            target=self._run, name="handeye-camera", daemon=True)
        self._thread.start()
        if not self._opened.wait(OPEN_TIMEOUT_S):
            self.stop()
            raise CameraError("相机启动超时。请降低分辨率、检查 USB3 连接或更换相机。")
        with self._lock:
            error = self._opened_error
            info = self._info
        if error is not None:
            self.stop()
            raise CameraError(error)
        if info is None:
            self.stop()
            raise CameraError("相机未返回设备信息")
        return info

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=5.0)
        with self._lock:
            self._connected = False
            self._camera = None
            self._frame = None
            self._corr = None
        self._opened.set()

    def latest_frame(self) -> Optional[np.ndarray]:
        with self._lock:
            if (not self._connected or self._frame is None
                    or time.monotonic() - self._frame_time > 2.5):
                return None
            return self._frame.copy()

    def status(self) -> dict[str, Any]:
        self.touch()
        with self._lock:
            connected = self._connected
            info = self._info
            warning = self._warning_override
            return {
                "connected": connected,
                "error": self._error,
                "camera": None if info is None else {
                    **info.to_dict(),
                    "warning": warning if warning is not None else info.warning,
                    "measuredFps": round(self._measured_fps, 1),
                },
                "detection": dict(self._detection) if connected else None,
            }

    def frame_jpeg(self, overlay: bool = True) -> Optional[bytes]:
        self.touch()
        with self._lock:
            if not self._connected or self._frame is None:
                return None
            frame = self._frame.copy()
            corr = self._corr
            K, dist = self._K, self._dist
        if overlay:
            try:
                if self.purpose == "capture":
                    if K is not None and dist is not None:
                        frame = draw_overlay(
                            frame, corr if isinstance(corr, BoardObservation) else None,
                            K, dist, axis_length_m=0.04)
                else:
                    frame = draw_correspondences(
                        frame, corr if isinstance(corr, BoardCorrespondences) else None)
            except Exception:
                pass
        ok, encoded = cv2.imencode(
            ".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
        return encoded.tobytes() if ok else None

    def _run(self) -> None:
        camera = None
        try:
            camera, info = open_camera(
                self.backend, self.path, self.width, self.height, self.fps)
            with self._lock:
                self._camera = camera
                self._info = info
                self._connected = True
            self._opened.set()
            consecutive = 0
            next_detect = 0.0
            times: list[float] = []
            last_fps = time.monotonic()
            while not self._stop.is_set():
                if time.monotonic() - self._last_access > IDLE_TIMEOUT_S:
                    with self._lock:
                        self._error = "相机空闲超时，已自动关闭"
                    break
                frame = camera.read(timeout_ms=READ_TIMEOUT_MS)
                now = time.monotonic()
                if self._stop.is_set():
                    break
                if frame is None:
                    consecutive += 1
                    if consecutive >= MAX_READ_TIMEOUTS:
                        raise CameraError("连续多帧超时，相机可能已断开")
                    continue
                consecutive = 0
                times.append(now)
                if len(times) > 30:
                    times = times[-30:]
                if len(times) >= 2 and now - last_fps >= 0.7:
                    last_fps = now
                    elapsed = times[-1] - times[0]
                    if elapsed > 0:
                        with self._lock:
                            self._measured_fps = (len(times) - 1) / elapsed
                if now >= next_detect:
                    next_detect = now + DETECT_INTERVAL_S
                    with self._lock:
                        spec = self._detect_spec
                        K, dist = self._K, self._dist
                    if self.purpose == "capture":
                        obs = None
                        if K is not None and dist is not None:
                            try:
                                obs = detect_board(frame, spec, K, dist, min_corners=4)
                            except Exception:
                                obs = None
                        with self._lock:
                            self._corr = obs
                            self._detection = _capture_detection_summary(obs)
                    else:
                        try:
                            corr = detect_board_points(frame, spec, min_corners=4)
                        except Exception:
                            corr = None
                        with self._lock:
                            self._corr = corr
                            self._detection = _detection_summary(corr)
                with self._lock:
                    self._frame = frame
                    self._frame_time = now
        except Exception as exc:  # noqa: BLE001 - report to the session/UI
            message = str(exc) or exc.__class__.__name__
            with self._lock:
                if not self._opened.is_set():
                    self._opened_error = message
                self._error = message
                self._connected = False
            self._opened.set()
        finally:
            if camera is not None:
                try:
                    camera.stop()
                except Exception:
                    pass
            with self._lock:
                self._camera = None
                self._connected = False
