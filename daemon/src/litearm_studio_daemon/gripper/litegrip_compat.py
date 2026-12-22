"""Adapter from the console's 1.x LiteGrip surface to the vendored 2.x SDK.

The daemon's gripper backend (:mod:`litearm_studio_daemon.gripper.backend.real`)
was written against the 1.x ``LiteGrip`` API shipped with v1.3.1 of the SDK.
The vendored SDK is now the 2.x line (``test/device-validation-20261125``,
commit e206ea6), whose public facade keeps most of that surface but changes a
few entry points.  The SDK itself is not modified; this module is the single
place that translates the old calls onto the new SDK:

``LiteGrip(config=...)``
    The 2.x constructor takes ``channel`` / ``can_id`` / ``mst_id`` directly and
    no longer accepts a pre-built ``GripperConfig`` (nor does it leave the
    config untouched: it loads the bundled factory calibration).  The adapter
    builds the SDK instance from the config's fields and then restores every
    config field from the caller's config, which is the 1.x behaviour the
    console (and its calibration gate) relies on — the console decides which
    calibration is in effect and tells the SDK explicitly.

``send_mit_frame`` -> ``_send_mit_frame``
    The 2.x facade made the low-level single-frame call private; the motion
    engine uses the same method internally.

``poll``
    Removed from the 2.x facade.  A non-blocking read is the same
    ``get_state(wait=False)`` call the tick already makes: it polls the bus and
    reports whether a status frame answered as ``fresh``.

``write_zero`` -> ``set_zero``
    The 2.x ``set_zero()`` returns a plain bool instead of the
    ``WriteZeroResult`` carrying the before/after angles.  The adapter reads the
    cached angle before and after the call and returns the same result shape.

``open`` / ``close`` with ``progress``
    The 2.x facade dropped the ``progress`` keyword (and the abort hook the
    console wires through it).  The SDK's own ``GripperActions`` engine — the
    object the facade delegates to — still accepts it, so the adapter calls the
    engine directly and records ``last_move_result`` as the facade would.

``calibrated`` flag
    The 1.x SDK treated a file written by ``save_calibration`` as calibrated
    (it wrote ``"calibrated": true``).  The 2.x SDK writes the live
    ``GripperConfig.calibrated`` flag instead, which the console's
    ``_apply_to_config`` never sets.  A probe result saved through the adapter
    would otherwise reload as uncalibrated and make the SDK's motion helpers
    refuse.  The adapter keeps the 1.x semantics: a successful load and a save
    both leave ``config.calibrated`` true.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Callable, Optional

from litegrip import (
    GripperConfig,
    LiteGrip as _SdkLiteGrip,
    LiteGripError,
    MotionConfig,
    describe_error,
)

__all__ = [
    "GripperConfig",
    "LiteGrip",
    "LiteGripError",
    "MotionConfig",
    "describe_error",
]

log = logging.getLogger("litearm_studio_daemon.gripper.litegrip_compat")

#: The config fields the 1.x constructor kept from the caller's ``GripperConfig``.
#: Copied onto the 2.x instance after construction because its constructor loads
#: the bundled factory calibration into its own config.
_CONFIG_FIELDS = (
    "kp",
    "kd",
    "pos_closed_rad",
    "pos_open_rad",
    "calibrated",
    "max_stroke_mm",
    "work_stroke_mm",
    "rad_to_mm",
)


@dataclass(frozen=True)
class WriteZeroResult:
    """The 1.x-shaped result of :meth:`LiteGrip.write_zero`."""

    before_rad: float
    after_rad: float
    ok: bool
    tolerance_rad: float = 1e-3


class LiteGrip:
    """1.x-compatible facade over the 2.x ``litegrip.LiteGrip``.

    Accepts the constructor keywords the console uses (notably
    ``config=GripperConfig()``) and forwards every runtime call the backend
    makes.  See the module docstring for the per-method mapping.
    """

    def __init__(
        self,
        channel: Optional[str] = None,
        can_id: Optional[int] = None,
        mst_id: Optional[int] = None,
        canfd_mode: Optional[bool] = None,
        motor_type: Any = None,
        config: Optional[GripperConfig] = None,
        motion_config: Optional[MotionConfig] = None,
        disable_on_disconnect: bool = True,
        mount: Optional[str] = None,
    ) -> None:
        cfg = config
        if channel is None:
            channel = getattr(cfg, "can_channel", None)
        if can_id is None:
            can_id = getattr(cfg, "can_id", None)
        if mst_id is None:
            mst_id = getattr(cfg, "mst_id", None)
        if canfd_mode is None:
            canfd_mode = getattr(cfg, "canfd_mode", None)

        #: The 2.x SDK picks classic/FD from the interface itself and only
        #: speaks DM4310, so these two 1.x knobs have no 2.x counterpart.
        #: Kept on the adapter so callers can still read them back.
        self._canfd_mode = None if canfd_mode is None else bool(canfd_mode)
        self._motor_type = motor_type

        kwargs: dict[str, Any] = {
            "disable_on_disconnect": bool(disable_on_disconnect),
        }
        if channel is not None:
            kwargs["channel"] = str(channel)
        if can_id is not None:
            kwargs["can_id"] = int(can_id)
        if mst_id is not None:
            kwargs["mst_id"] = int(mst_id)
        if motion_config is not None:
            kwargs["motion_config"] = motion_config
        if mount is not None:
            kwargs["mount"] = mount
        self._sdk = _SdkLiteGrip(**kwargs)

        if cfg is not None:
            for name in _CONFIG_FIELDS:
                if hasattr(cfg, name):
                    setattr(self._sdk.config, name, getattr(cfg, name))

    # ── properties the backend reads ────────────────────────────────────────
    @property
    def channel(self) -> str:
        return self._sdk.channel

    @property
    def can_id(self) -> int:
        return self._sdk.can_id

    @property
    def mst_id(self) -> int:
        return self._sdk.mst_id

    @property
    def canfd_mode(self) -> Optional[bool]:
        return self._canfd_mode

    @property
    def is_connected(self) -> bool:
        return self._sdk.is_connected

    @property
    def is_enabled(self) -> bool:
        return self._sdk.is_enabled

    @property
    def config(self) -> GripperConfig:
        return self._sdk.config

    @property
    def motion_config(self) -> MotionConfig:
        return self._sdk.motion_config

    @motion_config.setter
    def motion_config(self, value: MotionConfig) -> None:
        self._sdk.motion_config = value

    @property
    def actions(self) -> Any:
        """The SDK's motion engine (the 2.x facade has no public accessor)."""
        return self._sdk._actions

    @property
    def disable_on_disconnect(self) -> bool:
        return self._sdk.disable_on_disconnect

    @disable_on_disconnect.setter
    def disable_on_disconnect(self, value: bool) -> None:
        self._sdk.disable_on_disconnect = value

    @property
    def last_send_error(self) -> Optional[Exception]:
        return self._sdk.last_send_error

    # ── lifecycle ───────────────────────────────────────────────────────────
    def connect(self) -> bool:
        return self._sdk.connect()

    def disconnect(self) -> None:
        self._sdk.disconnect()

    def enable(self, retries: Optional[int] = None) -> Any:
        return self._sdk.enable(retries)

    def disable(self) -> bool:
        return self._sdk.disable()

    def clear_fault(self) -> bool:
        return self._sdk.clear_fault()

    def stop(self) -> None:
        self._sdk.stop()

    # ── control-rate primitives ─────────────────────────────────────────────
    def send_mit_frame(
        self,
        q: float,
        kp: float,
        kd: float,
        dq: float = 0.0,
        tau: float = 0.0,
    ) -> bool:
        return bool(
            self._sdk._send_mit_frame(q=q, kp=kp, kd=kd, dq=dq, tau=tau)
        )

    def poll(self, timeout_s: float = 0.0) -> bool:
        """Poll for one status frame; non-blocking by default.

        ``get_state(wait=False)`` is the 2.x public path for the same poll; its
        ``fresh`` flag is exactly "a status frame answered this read".  A
        positive timeout is forwarded to the bus so callers that want to wait
        keep that behaviour.
        """
        if not self._sdk.is_connected:
            return False
        if timeout_s <= 0.0:
            return bool(self._sdk.get_state(wait=False).fresh)
        with self._sdk._io_lock:
            can = self._sdk._can
            if can is None:
                return False
            return bool(can.poll(timeout_s=float(timeout_s)))

    def get_state(self, wait: bool = True) -> Any:
        return self._sdk.get_state(wait=wait)

    def refresh_status(self) -> bool:
        return self._sdk.refresh_status()

    def open(
        self,
        speed_mm_s: Optional[float] = None,
        *,
        progress: Optional[Callable[[Any], None]] = None,
    ) -> Any:
        self._sdk._check_connected()
        result = self._sdk._actions.open(speed_mm_s, progress=progress)
        self._sdk._last_move_result = result
        return result

    def close(
        self,
        speed_mm_s: Optional[float] = None,
        *,
        progress: Optional[Callable[[Any], None]] = None,
    ) -> Any:
        self._sdk._check_connected()
        result = self._sdk._actions.close(speed_mm_s, progress=progress)
        self._sdk._last_move_result = result
        return result

    # ── calibration ─────────────────────────────────────────────────────────
    def load_calibration(
        self,
        path: Optional[str] = None,
        template: Optional[str] = None,
    ) -> bool:
        loaded = bool(self._sdk.load_calibration(path, template=template))
        if loaded:
            # Keep 1.x semantics: a loaded calibration is calibrated.  The 2.x
            # save writes ``config.calibrated`` into the file, and a console
            # probe result is assembled via ``_apply_to_config`` without ever
            # setting that flag; without this the file would reload as
            # uncalibrated and the SDK helpers would refuse to move.
            self._sdk.config.calibrated = True
        return loaded

    def load_template(self, name: str) -> bool:
        return bool(self._sdk.load_template(name))

    def save_calibration(self, path: Optional[str] = None) -> str:
        self._sdk.config.calibrated = True
        return self._sdk.save_calibration(path)

    def write_zero(self) -> WriteZeroResult:
        """Write the encoder zero via the 2.x ``set_zero`` and report both angles."""
        self._sdk._check_connected()
        self._sdk._check_enabled()
        before = float(self._sdk.get_state(wait=False).position_rad)
        ok = bool(self._sdk.set_zero())
        after = float(self._sdk.get_state(wait=False).position_rad)
        return WriteZeroResult(before_rad=before, after_rad=after, ok=ok)

    # ── context manager ─────────────────────────────────────────────────────
    def __enter__(self) -> "LiteGrip":
        self.connect()
        return self

    def __exit__(self, *args: Any) -> None:
        self.disconnect()

    def __repr__(self) -> str:
        return f"LiteGrip({self._sdk!r})"
