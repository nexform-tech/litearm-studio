"""Hand-eye calibration adapter: offline workflow and WS transport."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

import cv2
import pytest
from fastapi.testclient import TestClient
from handeye_studio.data import demo_dataset_dir

from litearm_studio_daemon.handeye import HandeyeError, HandeyeSession, is_handeye_command
from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session


class _FakeCamera:
    def __init__(self, image):
        self._lock = threading.Lock()
        self._image = image
        self.reads = 0
        self.stopped = False

    def set_image(self, image) -> None:
        with self._lock:
            self._image = image

    def read(self, timeout_ms: int = 800):
        time.sleep(0.01)
        with self._lock:
            self.reads += 1
            return None if self._image is None else self._image.copy()

    def stop(self) -> None:
        self.stopped = True


def _dataset_without_metadata(tmp_path: Path) -> Path:
    src = demo_dataset_dir("eye_in_hand")
    dst = tmp_path / "dataset"
    shutil.copytree(src, dst)
    manifest = dst / "capture.json"
    doc = json.loads(manifest.read_text(encoding="utf-8"))
    doc["camera"].pop("intrinsics", None)
    doc.pop("board", None)
    manifest.write_text(json.dumps(doc), encoding="utf-8")
    return dst


def test_command_prefix() -> None:
    assert is_handeye_command("handeye.solve")
    assert not is_handeye_command("gripper.open")


def test_load_demo_detects_and_solves(tmp_path: Path) -> None:
    session = HandeyeSession(results_dir=tmp_path)
    snap = session.execute("handeye.load_demo", {"mode": "eye_in_hand"})
    assert snap["mode"] == "eye_in_hand"
    assert snap["dataset"]["samples"] == 14
    assert snap["dataset"]["source"] == "demo"
    assert snap["counts"]["pass"] == 14
    assert snap["canSolve"] is True
    assert snap["result"] is None

    snap = session.execute("handeye.solve", {})
    result = snap["result"]
    assert result["bestMethod"] in {row["method"] for row in result["methods"]}
    assert result["quality"] in {"excellent", "good", "usable", "low"}
    assert [t["name"] for t in result["transforms"]] == ["T_flange_cam", "T_base_board"]
    assert len(result["poses"]) == 14


def test_exclude_requires_enough_views(tmp_path: Path) -> None:
    session = HandeyeSession(results_dir=tmp_path)
    session.execute("handeye.load_demo", {"mode": "eye_to_hand"})
    session.execute("handeye.solve", {})
    snap = session.execute("handeye.exclude", {"indices": list(range(12))})
    assert snap["included"] == 2
    assert snap["result"] is None
    with pytest.raises(HandeyeError) as exc:
        session.execute("handeye.solve", {})
    assert exc.value.reason == "not_enough_views"


def test_export_writes_json_and_yaml(tmp_path: Path) -> None:
    session = HandeyeSession(results_dir=tmp_path)
    session.execute("handeye.load_demo", {"mode": "eye_in_hand"})
    session.execute("handeye.solve", {})
    out = session.execute("handeye.export", {"format": "json"})
    path = Path(out["path"])
    assert path.parent == tmp_path and path.suffix == ".json"
    payload = json.loads(path.read_text(encoding="utf-8"))
    assert payload["transforms"]["T_flange_cam"]["matrix"][3] == [0, 0, 0, 1]
    out = session.execute("handeye.export", {"format": "yaml"})
    assert Path(out["path"]).suffix == ".yaml" and Path(out["path"]).is_file()


def test_load_missing_dataset_reports_reason(tmp_path: Path) -> None:
    session = HandeyeSession(results_dir=tmp_path)
    with pytest.raises(HandeyeError) as exc:
        session.execute("handeye.load_dataset", {"path": str(tmp_path / "nope")})
    assert exc.value.reason == "load_failed"


def test_ws_handeye_command_and_image_endpoint(tmp_path: Path) -> None:
    handeye = HandeyeSession(results_dir=tmp_path)
    arm = Session(port_finder=lambda: None)
    app = create_app(arm, handeye=handeye, version="test",
                     repo_dist=Path("/nonexistent-ui"))
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                hello = ws.receive_json()
                assert hello["t"] == "hello" and hello["handeye"] is True
                for _ in range(10):
                    if ws.receive_json()["t"] == "handeye_state":
                        break
                ws.send_json({"t": "cmd", "id": 1, "m": "handeye.load_demo",
                              "p": {"mode": "eye_in_hand"}})
                res = None
                for _ in range(20):
                    frame = ws.receive_json()
                    if frame.get("t") == "res" and frame.get("id") == 1:
                        res = frame
                        break
                assert res is not None and res["ok"] is True
                assert res["v"]["counts"]["pass"] == 14

            response = client.get("/api/handeye/image", params={"index": 0})
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("image/")
            assert len(response.content) > 1000
            assert client.get("/api/handeye/image",
                              params={"index": 99}).status_code == 404
            evil = client.get("/api/handeye/image", params={"index": 0},
                              headers={"origin": "http://evil.example"})
            assert evil.status_code == 403
    finally:
        arm.close()


def test_default_board_and_printable_pdf(tmp_path: Path) -> None:
    handeye = HandeyeSession(results_dir=tmp_path)
    arm = Session(port_finder=lambda: None)
    app = create_app(arm, handeye=handeye, version="test",
                     repo_dist=Path("/nonexistent-ui"))
    try:
        board = handeye.execute("handeye.status", {})["defaultBoard"]
        assert (board["squaresX"], board["squaresY"]) == (7, 5)
        assert (board["squareLengthMm"], board["markerLengthMm"]) == (30, 22)
        assert (board["physicalWidthMm"], board["physicalHeightMm"]) == (210, 150)
        with TestClient(app) as client:
            pdf = client.get("/api/handeye/board/pdf")
            assert pdf.status_code == 200
            assert pdf.headers["content-type"].startswith("application/pdf")
            assert pdf.content.startswith(b"%PDF")
            preview = client.get("/api/handeye/board/preview")
            assert preview.status_code == 200
            assert preview.headers["content-type"] == "image/png"
            assert preview.content.startswith(b"\x89PNG")
    finally:
        arm.close()


def test_dataset_without_metadata_gets_imported_intrinsics(tmp_path: Path) -> None:
    dataset = _dataset_without_metadata(tmp_path)
    session = HandeyeSession(results_dir=tmp_path / "results")
    snap = session.execute("handeye.load_dataset", {"path": str(dataset)})
    assert snap["dataset"]["samples"] == 14
    assert snap["board"]["squaresX"] == 7
    assert snap["intrinsics"] is None
    assert snap["canSolve"] is False

    handeye_result = tmp_path / "result.json"
    handeye_result.write_text(json.dumps({
        "transforms": {},
        "intrinsic_matrix": [[700, 0, 480], [0, 700, 360], [0, 0, 1]],
        "distortion_coefficients": [0, 0, 0, 0, 0], "width": 960, "height": 720,
    }), encoding="utf-8")
    with pytest.raises(HandeyeError) as exc:
        session.execute("handeye.import_intrinsics", {"path": str(handeye_result)})
    assert exc.value.reason == "invalid_intrinsics"

    wrong_size = tmp_path / "wrong_size.json"
    wrong_size.write_text(json.dumps({
        "intrinsic_matrix": [[500, 0, 320], [0, 500, 240], [0, 0, 1]],
        "distortion_coefficients": [0, 0, 0, 0, 0], "width": 640, "height": 480,
    }), encoding="utf-8")
    with pytest.raises(HandeyeError) as exc:
        session.execute("handeye.import_intrinsics", {"path": str(wrong_size)})
    assert exc.value.reason == "intrinsics_mismatch"

    good = tmp_path / "intrinsics.json"
    good.write_text(json.dumps({
        "intrinsic_matrix": [[700, 0, 480], [0, 700, 360], [0, 0, 1]],
        "distortion_coefficients": [0, 0, 0, 0, 0], "width": 960, "height": 720,
    }), encoding="utf-8")
    snap = session.execute("handeye.import_intrinsics", {"path": str(good)})
    assert snap["intrinsics"]["source"] == "json"
    assert snap["intrinsics"]["meta"]["file"] == str(good)
    assert snap["counts"]["pass"] == 14
    assert snap["canSolve"] is True


def test_use_camera_intrinsics_from_sdk_scan(tmp_path: Path, monkeypatch) -> None:
    dataset = _dataset_without_metadata(tmp_path)
    session = HandeyeSession(results_dir=tmp_path / "results")
    session.execute("handeye.load_dataset", {"path": str(dataset)})
    from litearm_studio_daemon.handeye import probe

    scan = {
        "cameras": [{
            "backend": "realsense", "name": "D435i", "path": "123",
            "sizes": [
                {"width": 640, "height": 480, "source": "factory",
                 "K": [[500, 0, 320], [0, 500, 240], [0, 0, 1]],
                 "dist": [0, 0, 0, 0, 0]},
                {"width": 960, "height": 720, "source": "factory",
                 "K": [[700, 0, 480], [0, 700, 360], [0, 0, 1]],
                 "dist": [0, 0, 0, 0, 0],
                 "adaptation": {"original": "brown_conrady", "status": "直接使用"}},
            ],
        }],
        "errors": [],
    }
    monkeypatch.setattr(probe, "scan_cameras", lambda _root: scan)
    result = session.execute("handeye.scan_cameras", {})
    assert result["errors"] == []
    assert result["cameras"][0]["preferred"] == [640, 480]

    with pytest.raises(HandeyeError) as exc:
        session.execute("handeye.use_camera_intrinsics", {
            "backend": "realsense", "path": "123", "width": 640, "height": 480})
    assert exc.value.reason == "intrinsics_mismatch"

    snap = session.execute("handeye.use_camera_intrinsics", {
        "backend": "realsense", "path": "123", "width": 960, "height": 720})
    assert snap["intrinsics"]["source"] == "factory"
    assert snap["intrinsics"]["meta"]["name"] == "D435i"
    assert snap["intrinsics"]["meta"]["adaptation"]["original"] == "brown_conrady"
    assert snap["counts"]["pass"] == 14


def test_intrinsics_calibration_camera_flow(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    from litearm_studio_daemon.handeye import camera as camera_mod
    from litearm_studio_daemon.handeye import probe

    images = [
        cv2.imread(str(demo_dataset_dir("eye_in_hand") / f"{i:04d}.jpg"))
        for i in range(6)
    ]
    assert all(image is not None for image in images)
    fake = _FakeCamera(images[0])
    opened = []

    def fake_open(backend, path, width, height, fps):
        opened.append((backend, path, width, height, fps))
        return fake, camera_mod.CameraInfo("uvc", "Fake UVC", path, width, height, fps)

    monkeypatch.setattr(camera_mod, "open_camera", fake_open)
    monkeypatch.setattr(
        probe, "scan_cameras", lambda _root: {"cameras": [], "errors": []})
    session = HandeyeSession(results_dir=tmp_path / "results")
    arm = Session(port_finder=lambda: None)
    app = create_app(arm, handeye=session, version="test",
                     repo_dist=Path("/nonexistent-ui"))
    try:
        dataset = _dataset_without_metadata(tmp_path)
        session.execute("handeye.load_dataset", {"path": str(dataset)})
        with pytest.raises(HandeyeError) as exc:
            session.execute("handeye.intrinsics.capture", {})
        assert exc.value.reason == "camera_not_connected"
        with pytest.raises(HandeyeError) as exc:
            session.execute("handeye.intrinsics.solve", {})
        assert exc.value.reason == "intrinsics_not_enough_views"

        session.execute("handeye.camera.start", {
            "backend": "uvc", "path": "/dev/video-fake",
            "width": 960, "height": 720, "fps": 30})
        assert opened == [("uvc", "/dev/video-fake", 960, 720, 30)]
        deadline = time.time() + 3.0
        status = {}
        while time.time() < deadline:
            status = session.camera_status()
            if status["connected"] and status["detection"]["nCorners"] >= 8:
                break
            time.sleep(0.05)
        assert status["connected"] is True
        assert status["camera"]["name"] == "Fake UVC"
        assert status["detection"]["detected"] is True
        assert status["detection"]["squaresX"] == 7
        assert session.execute("handeye.scan_cameras", {})["cameras"] == []

        with TestClient(app) as client:
            frame = client.get("/api/handeye/camera/frame")
            assert frame.status_code == 200
            assert frame.headers["content-type"] == "image/jpeg"
            assert frame.content.startswith(b"\xff\xd8")
            stat = client.get("/api/handeye/camera/status")
            assert stat.status_code == 200 and stat.json()["connected"] is True

            for i, image in enumerate(images):
                before = fake.reads
                fake.set_image(image)
                deadline = time.time() + 2.0
                while fake.reads < before + 2 and time.time() < deadline:
                    time.sleep(0.01)
                snap = session.execute("handeye.intrinsics.capture", {})
                assert len(snap["intrinsicsCalibration"]["views"]) == i + 1
            view = client.get("/api/handeye/intrinsics/view", params={"index": 0})
            assert view.status_code == 200
            assert view.headers["content-type"] == "image/jpeg"

            snap = session.execute("handeye.intrinsics.solve", {"fix_k3": True})
            result = snap["intrinsicsCalibration"]["result"]
            assert result is not None
            assert (result["width"], result["height"]) == (960, 720)
            assert result["matrix"][0][0] > 0 and result["rmsPx"] > 0
            assert len(result["distortion"]) == 5

            outcome = session.execute("handeye.intrinsics.apply", {})
            assert outcome["applied"] is True and outcome["warning"] is None
            written = Path(outcome["path"])
            assert written.is_file()
            assert str(tmp_path / "data") in str(written)
            snap = session.snapshot()
            assert snap["intrinsics"]["source"] == "calibrated"
            assert snap["intrinsics"]["rms"] == pytest.approx(result["rmsPx"])
            assert snap["intrinsicsCalibration"]["views"] == []
            assert session.camera_status()["connected"] is False
            assert fake.stopped is True
    finally:
        arm.close()
        session.close()


def test_intrinsics_reset_stops_camera_and_keeps_views_locked(tmp_path: Path, monkeypatch) -> None:
    from litearm_studio_daemon.handeye import camera as camera_mod

    image = cv2.imread(str(demo_dataset_dir("eye_in_hand") / "0000.jpg"))
    assert image is not None
    fake = _FakeCamera(image)
    monkeypatch.setattr(
        camera_mod, "open_camera",
        lambda backend, path, width, height, fps: (
            fake, camera_mod.CameraInfo("uvc", "Fake UVC", path, width, height, fps)))
    session = HandeyeSession(results_dir=tmp_path / "results")
    try:
        session.execute("handeye.camera.start", {
            "backend": "uvc", "path": "/dev/video-fake",
            "width": 960, "height": 720, "fps": 30})
        deadline = time.time() + 3.0
        while time.time() < deadline:
            if session.camera_status()["detection"]["nCorners"] >= 8:
                break
            time.sleep(0.05)
        session.execute("handeye.intrinsics.capture", {})
        with pytest.raises(HandeyeError) as exc:
            session.execute("handeye.camera.start", {
                "backend": "uvc", "path": "/dev/video-other",
                "width": 960, "height": 720, "fps": 30})
        assert exc.value.reason == "calibration_busy"
        snap = session.execute("handeye.intrinsics.reset", {})
        assert snap["intrinsicsCalibration"]["views"] == []
        assert session.camera_status()["connected"] is False
    finally:
        session.close()


def test_live_capture_flow(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    from litearm_studio_daemon.handeye import camera as camera_mod

    images = [
        cv2.imread(str(demo_dataset_dir("eye_in_hand") / f"{i:04d}.jpg"))
        for i in range(4)
    ]
    assert all(image is not None for image in images)
    fake = _FakeCamera(images[0])
    monkeypatch.setattr(
        camera_mod, "open_camera",
        lambda backend, path, width, height, fps: (
            fake, camera_mod.CameraInfo("uvc", "Fake UVC", path, width, height, fps)))
    session = HandeyeSession(results_dir=tmp_path / "results")
    arm = Session(port_finder=lambda: None)
    app = create_app(arm, handeye=session, version="test",
                     repo_dist=Path("/nonexistent-ui"))
    try:
        good = tmp_path / "intrinsics.json"
        good.write_text(json.dumps({
            "intrinsic_matrix": [[700, 0, 480], [0, 700, 360], [0, 0, 1]],
            "distortion_coefficients": [0, 0, 0, 0, 0], "width": 960, "height": 720,
        }), encoding="utf-8")
        session.execute("handeye.import_intrinsics", {"path": str(good)})
        snap = session.execute("handeye.capture.start", {
            "backend": "uvc", "path": "/dev/video-fake",
            "width": 960, "height": 720, "fps": 30})
        assert snap["capture"]["active"] is True
        assert snap["capture"]["captures"] == []
        deadline = time.time() + 3.0
        status = {}
        while time.time() < deadline:
            status = session.camera_status()
            if status["connected"] and status["detection"]["nCorners"] >= 8:
                break
            time.sleep(0.05)
        assert status["detection"]["detected"] is True
        assert status["detection"]["reprojPx"] is not None

        pose = [0.3, 0.1, 0.4, 0.0, 0.0, 0.0]

        def take(image) -> dict:
            before = fake.reads
            fake.set_image(image)
            deadline = time.time() + 2.0
            while fake.reads < before + 2 and time.time() < deadline:
                time.sleep(0.01)
            return session.execute("handeye.capture.take", {"pose": pose})

        session.execute("handeye.capture.pose", {"pose": pose})
        snap = take(images[0])
        assert len(snap["capture"]["captures"]) == 1
        assert snap["capture"]["board"]["squaresX"] == 7
        with pytest.raises(HandeyeError) as exc:
            session.execute("handeye.capture.finish", {})
        assert exc.value.reason == "capture_not_enough"

        with TestClient(app) as client:
            shot = client.get("/api/handeye/capture/image", params={"index": 0})
            assert shot.status_code == 200
            assert shot.headers["content-type"] == "image/jpeg"

        session.execute("handeye.capture.pose", {"pose": pose})
        moved = [pose[0] + 0.02, pose[1], pose[2], pose[3], pose[4], pose[5]]
        with pytest.raises(HandeyeError) as exc:
            session.execute("handeye.capture.take", {"pose": moved})
        assert exc.value.reason == "capture_rejected"

        snap = take(images[1])
        snap = take(images[2])
        assert len(snap["capture"]["captures"]) == 3
        snap = session.execute("handeye.capture.undo", {})
        assert len(snap["capture"]["captures"]) == 2
        snap = take(images[3])
        assert len(snap["capture"]["captures"]) == 3
        folder = Path(snap["capture"]["folder"])
        snap = session.execute("handeye.capture.finish", {})
        assert snap["capture"] is None
        assert snap["dataset"]["samples"] == 3
        assert snap["counts"]["pass"] == 3
        assert (folder / "capture.json").is_file()
        assert session.camera_status()["connected"] is False
        assert fake.stopped is True
    finally:
        arm.close()
        session.close()


def test_daemon_imports_without_the_handeye_library() -> None:
    """缺 `handeye_studio` 时 daemon 仍能导入并降级为"没有标定会话"。"""
    script = """
import sys
class Block:
    def find_spec(self, name, path=None, target=None):
        if name.split(".")[0] == "handeye_studio":
            raise ImportError("blocked")
sys.meta_path.insert(0, Block())
from litearm_studio_daemon.__main__ import build_handeye_session
from litearm_studio_daemon.handeye import is_handeye_command
assert is_handeye_command("handeye.solve")
assert not is_handeye_command("gripper.open")
assert build_handeye_session() is None
"""
    subprocess.run([sys.executable, "-c", script], check=True)
