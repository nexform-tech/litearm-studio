"""Run the hand-eye camera probe in a child process.

The probe imports vendor SDKs and (for Orbbec) briefly claims the USB device, so
it must stay out of the daemon process, as in the Qt workbench.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

TIMEOUT_S = 8
_MARKER = "HAND_EYE_PROBE="


def _command(root: Path) -> list[str]:
    args = ["--handeye-camera-probe", str(root)]
    if getattr(sys, "frozen", False):
        return [sys.executable, *args]
    return [sys.executable, "-u", "-m", "litearm_studio_daemon", *args]


def _env() -> dict[str, str]:
    env = dict(os.environ)
    if not getattr(sys, "frozen", False):
        root = str(Path(__file__).resolve().parents[2])
        parts = [p for p in env.get("PYTHONPATH", "").split(os.pathsep) if p]
        if root not in parts:
            env["PYTHONPATH"] = os.pathsep.join([root, *parts])
    env["PYTHONUNBUFFERED"] = "1"
    return env


def probe_main(argv: list[str]) -> int:
    root = Path(argv[0]) if argv else Path.cwd()
    try:
        from handeye_studio.core.camera_probe import scan

        result = scan(root)
    except Exception as exc:  # noqa: BLE001 - report as a probe error to the parent
        result = {"cameras": [], "errors": [str(exc)]}
    print(_MARKER + json.dumps(result, allow_nan=False), flush=True)
    return 0


def scan_cameras(root: Path) -> dict[str, Any]:
    try:
        proc = subprocess.run(
            _command(root), capture_output=True, text=True,
            timeout=TIMEOUT_S, env=_env())
    except subprocess.TimeoutExpired:
        return {"cameras": [], "errors": ["相机扫描超时，请检查驱动后刷新。"]}
    except OSError as exc:
        return {"cameras": [], "errors": [str(exc)]}
    for line in proc.stdout.splitlines():
        if line.startswith(_MARKER):
            try:
                result = json.loads(line[len(_MARKER):])
            except ValueError:
                break
            if isinstance(result, dict):
                return result
    return {"cameras": [], "errors": ["相机扫描失败，请检查驱动后刷新。"]}
