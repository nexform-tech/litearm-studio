"""The 1.x facade the console uses on top of the vendored 2.x LiteGrip SDK.

The daemon backend was written against ``litegrip`` v1.3.1.  The SDK in
``sdk/litegrip-python`` is now the 2.x line (``e206ea6``), and the adapter in
:mod:`litearm_studio_daemon.gripper.litegrip_compat` is what keeps the
backend's calls working without touching the SDK.  These tests pin every
translated entry point, first against a stub of the 2.x surface and then
against the real installed SDK (no CAN hardware needed).
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from litearm_studio_daemon.gripper import litegrip_compat
from litearm_studio_daemon.gripper.litegrip_compat import (
    GripperConfig,
    LiteGrip,
)


class _FakeConfig:
    def __init__(self, **kwargs: Any) -> None:
        self.can_channel = "can0"
        self.can_id = 0x08
        self.mst_id = 0x18
        self.kp = 100.0
        self.kd = 2.0
        self.pos_closed_rad = 1.14
        self.pos_open_rad = 0.0
        self.calibrated = False
        self.max_stroke_mm = 120.0
        self.work_stroke_mm = 0.0
        self.rad_to_mm = 66.0
        for key, value in kwargs.items():
            setattr(self, key, value)


class _FakeActions:
    def __init__(self) -> None:
        self.calls: list[tuple[str, Any, Any]] = []

    def open(self, speed_mm_s: float | None = None, *, progress=None) -> Any:
        self.calls.append(("open", speed_mm_s, progress))
        return SimpleNamespace(ok=True, reached=True, stalled=False)

    def close(self, speed_mm_s: float | None = None, *, progress=None) -> Any:
        self.calls.append(("close", speed_mm_s, progress))
        return SimpleNamespace(ok=True, reached=False, stalled=True)


class _FakeNewSdk:
    """Only the 2.x surface — no ``send_mit_frame``, ``poll`` or ``write_zero``."""

    def __init__(self, **kwargs: Any) -> None:
        self.init_kwargs = kwargs
        self.channel = kwargs.get("channel", "can0")
        self.can_id = kwargs.get("can_id", 0x08)
        self.mst_id = kwargs.get("mst_id", 0x18)
        self.is_connected = False
        self.is_enabled = False
        self.config = _FakeConfig()
        self.motion_config = SimpleNamespace(stop_lead_mm=0.7)
        self.disable_on_disconnect = kwargs.get("disable_on_disconnect", True)
        self.last_send_error = None
        self._actions = _FakeActions()
        self._states: list[Any] = []
        self._next_state = SimpleNamespace(
            position_rad=0.5, velocity_rad_s=0.0, torque_nm=0.1,
            temperature_mos=30, temperature_coil=35, error_code=1,
            fresh=True,
        )
        self.mit_calls: list[tuple[float, float, float, float, float]] = []
        self.set_zero_calls = 0
        self.set_zero_result = True
        self.load_result = True
        self.saved: list[str | None] = []
        self.load_calls: list[tuple[Any, Any]] = []
        self._last_move_result = None
        self._io_lock = __import__("threading").RLock()
        self._can = SimpleNamespace(poll=lambda timeout_s=0.0: True)

    @property
    def last_move_result(self) -> Any:
        return self._last_move_result

    def connect(self) -> bool:
        self.is_connected = True
        return True

    def disconnect(self) -> None:
        self.is_connected = False

    def enable(self, retries=None):
        return SimpleNamespace(ok=True, tries=1)

    def disable(self) -> bool:
        return True

    def clear_fault(self) -> bool:
        return True

    def stop(self) -> None:
        return None

    def get_state(self, wait: bool = True) -> Any:
        if self._states:
            return self._states.pop(0)
        return self._next_state

    def _send_mit_frame(self, q, kp, kd, dq=0.0, tau=0.0) -> bool:
        self.mit_calls.append((q, kp, kd, dq, tau))
        return True

    def set_zero(self) -> bool:
        self.set_zero_calls += 1
        return self.set_zero_result

    def load_calibration(self, path=None, template=None) -> bool:
        self.load_calls.append((path, template))
        if self.load_result:
            self.config.calibrated = False  # a 2.x-saved probe file says false
        return self.load_result

    def load_template(self, name: str) -> bool:
        self.load_calls.append(("template", name))
        return True

    def save_calibration(self, path=None) -> str:
        self.saved.append(path)
        return path or "/tmp/calib.json"

    def _check_connected(self) -> None:
        if not self.is_connected:
            raise RuntimeError("not connected")

    def _check_enabled(self) -> None:
        if not self.is_enabled:
            raise RuntimeError("not enabled")


@pytest.fixture
def fake_sdk(monkeypatch: pytest.MonkeyPatch) -> type[_FakeNewSdk]:
    monkeypatch.setattr(litegrip_compat, "_SdkLiteGrip", _FakeNewSdk)
    return _FakeNewSdk


def _compat(**kwargs: Any) -> LiteGrip:
    return LiteGrip(**kwargs)


def test_config_is_used_and_its_fields_override_the_sdks_factory_load(
        fake_sdk: type[_FakeNewSdk]) -> None:
    cfg = GripperConfig()
    cfg.can_channel = "can1"
    cfg.can_id = 9
    cfg.mst_id = 0x19
    cfg.max_stroke_mm = 85.0
    cfg.calibrated = False
    cfg.pos_closed_rad = 1.1
    cfg.pos_open_rad = -0.2
    cfg.rad_to_mm = 52.0
    cfg.kp = 80.0
    cfg.kd = 3.0

    g = _compat(config=cfg)
    sdk = g._sdk
    assert sdk.init_kwargs["channel"] == "can1"
    assert sdk.init_kwargs["can_id"] == 9
    assert sdk.init_kwargs["mst_id"] == 0x19
    assert g.channel == "can1"
    assert g.mst_id == 0x19
    assert g.config.max_stroke_mm == 85.0
    assert g.config.calibrated is False
    assert g.config.pos_closed_rad == 1.1
    assert g.config.pos_open_rad == -0.2
    assert g.config.rad_to_mm == 52.0
    assert g.config.kp == 80.0
    assert g.config.kd == 3.0
    # The motion config is the SDK's own object, so assigning the press lead
    # reaches the engine.
    g.motion_config.stop_lead_mm = 0.35
    assert sdk.motion_config.stop_lead_mm == 0.35


def test_send_mit_frame_forwards_to_the_private_sdk_call(
        fake_sdk: type[_FakeNewSdk]) -> None:
    g = _compat()
    assert g.send_mit_frame(q=0.1, kp=10.0, kd=1.5, dq=-0.2, tau=0.3) is True
    assert g._sdk.mit_calls == [(0.1, 10.0, 1.5, -0.2, 0.3)]


def test_poll_reports_fresh_from_get_state_without_waiting(
        fake_sdk: type[_FakeNewSdk]) -> None:
    g = _compat()
    assert g.poll() is False          # not connected
    g.connect()
    assert g.poll() is True
    g._sdk._next_state = SimpleNamespace(fresh=False)
    assert g.poll() is False


def test_open_and_close_forward_progress_to_the_sdk_engine(
        fake_sdk: type[_FakeNewSdk]) -> None:
    g = _compat()
    g.connect()
    seen: list[Any] = []

    def on_progress(sample: Any) -> None:
        seen.append(sample)

    g.open(40.0, progress=on_progress)
    g.close(30.0, progress=on_progress)
    name, speed, progress = g._sdk._actions.calls[0]
    assert (name, speed) == ("open", 40.0)
    assert progress is on_progress
    assert g._sdk._actions.calls[1][:2] == ("close", 30.0)
    assert g._sdk.last_move_result is not None


def test_write_zero_reads_the_angle_before_and_after_set_zero(
        fake_sdk: type[_FakeNewSdk]) -> None:
    g = _compat()
    g.connect()
    g._sdk.is_enabled = True
    g._sdk._states = [
        SimpleNamespace(position_rad=-1.2),
        SimpleNamespace(position_rad=0.001),
    ]
    result = g.write_zero()
    assert g._sdk.set_zero_calls == 1
    assert result.before_rad == pytest.approx(-1.2)
    assert result.after_rad == pytest.approx(0.001)
    assert result.ok is True

    g._sdk._states = [
        SimpleNamespace(position_rad=0.3),
        SimpleNamespace(position_rad=0.3),
    ]
    g._sdk.set_zero_result = False
    assert g.write_zero().ok is False


def test_load_and_save_keep_the_1x_calibrated_semantics(
        fake_sdk: type[_FakeNewSdk], tmp_path: Path) -> None:
    g = _compat()
    assert g.load_calibration("/tmp/a.json") is True
    assert g._sdk.load_calls == [("/tmp/a.json", None)]
    assert g.config.calibrated is True

    g.load_calibration(template="reverse")
    assert g._sdk.load_calls[-1] == (None, "reverse")
    assert g.config.calibrated is True

    g._sdk.config.calibrated = False
    assert g.save_calibration(str(tmp_path / "out.json")).endswith("out.json")
    assert g._sdk.config.calibrated is True


# ── against the real vendored 2.x SDK (no CAN) ──────────────────────────────

def test_the_installed_sdk_is_the_2x_line_and_the_adapter_bridges_it() -> None:
    import litegrip

    # If the old SDK were still installed, send_mit_frame would exist there and
    # these tests would prove nothing about the adapter.
    assert not hasattr(litegrip.LiteGrip, "send_mit_frame")
    assert not hasattr(litegrip.LiteGrip, "write_zero")
    assert hasattr(litegrip.LiteGrip, "set_zero")

    cfg = GripperConfig()
    cfg.can_channel = "can0"
    cfg.max_stroke_mm = 85.0
    g = LiteGrip(config=cfg)
    assert g.config.max_stroke_mm == 85.0
    assert g.config.calibrated is False
    assert g.channel == "can0"
    assert g.mst_id == 0x18
    assert g.motion_config.stop_lead_mm > 0.0
    g.motion_config.stop_lead_mm = 0.65

    assert g.load_calibration(template="normal") is True
    assert g.config.calibrated is True
    closed = g.config.pos_closed_rad
    opened = g.config.pos_open_rad
    assert closed > opened


def test_a_probe_result_saved_through_the_adapter_reloads_as_calibrated(
        tmp_path: Path) -> None:
    """The console's probe path: set limits on the config, save, reload.

    ``_apply_to_config`` never sets ``config.calibrated``; the 2.x save would
    write ``"calibrated": false`` if the adapter did not keep the 1.x rule.
    """
    cfg = GripperConfig()
    cfg.can_channel = "can0"
    cfg.max_stroke_mm = 85.0
    g = LiteGrip(config=cfg)
    g.config.pos_closed_rad = 0.837148
    g.config.pos_open_rad = -0.813878
    g.config.rad_to_mm = 53.298
    assert g.config.calibrated is False

    path = g.save_calibration(str(tmp_path / "probe.json"))
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    assert data["calibrated"] is True

    # Fresh instance, the same thing the console's save path does next.
    g2 = LiteGrip(config=cfg)
    assert g2.load_calibration(path) is True
    assert g2.config.calibrated is True
    assert g2.config.pos_closed_rad == pytest.approx(0.837148)
    assert g2.config.pos_open_rad == pytest.approx(-0.813878)
