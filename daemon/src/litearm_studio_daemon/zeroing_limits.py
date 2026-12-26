"""Per-arm recovery records for interrupted zeroing. Never replay writes."""
from __future__ import annotations

import json
import math
import os
import tempfile
from pathlib import Path

from .ports import default_config_path


def record_path(serial: str | None) -> Path:
    # A port name can change across reconnects. Share a conservative fallback
    # for unidentified arms and only clear it on a matching readback.
    key = serial.encode().hex() if serial else "unknown"
    return default_config_path().parent / "zeroing" / (key + ".json")


def read_pair(arm, joint):
    msg = arm.params.get_joint_param(joint - 1)
    p = getattr(msg, "value", msg)
    if getattr(p, "idx", None) != joint - 1:
        raise ValueError("Unexpected joint in limit readback")
    return checked_pair(p.q_min, p.q_max)


def checked_pair(lo, hi):
    lo, hi = float(lo), float(hi)
    if not (math.isfinite(lo) and math.isfinite(hi) and lo < hi):
        raise ValueError("Invalid joint limits")
    if lo <= -12 and hi >= 12:
        raise ValueError("Cannot use widened limits as a baseline")
    return lo, hi


def load(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    if not isinstance(data, dict) or not data or not set(data) <= set("1234567"):
        raise ValueError("Invalid limit record")
    return {int(j): checked_pair(*pair) for j, pair in data.items()}


def save(path, limits):
    if not limits:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(limits, f, allow_nan=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)
