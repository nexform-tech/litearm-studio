"""Shared catalog data loaded by the daemon and imported by the UI."""
from __future__ import annotations

import json
from importlib import resources

from litearm.errors import FAULT_TEXT


def _load(name: str) -> dict:
    raw = resources.files("litearm_studio_daemon").joinpath(name).read_text("utf-8")
    return json.loads(raw)


def test_fault_catalog_reasons_match_sdk() -> None:
    catalog = _load("fault_catalog.json")
    assert sorted(int(k) for k in catalog["firmwareReasons"]) == sorted(FAULT_TEXT["zh-CN"])


def test_error_catalog_maps_known_daemon_errors() -> None:
    catalog = _load("error_catalog.json")
    assert catalog["kindKeys"]["MotionBusyError"] == "motionBusy"
    assert catalog["rejectedKeys"]["16:8"] == "notActivated"
