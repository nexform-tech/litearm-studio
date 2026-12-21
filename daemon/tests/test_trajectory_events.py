"""示教轨迹夹爪事件模型 (`trajectory_events.normalize_events`) 的单测。"""
from __future__ import annotations

import pytest

from litearm_studio_daemon.trajectory_events import (
    GRASP_FORCE_MAX_N,
    MAX_TRAJECTORY_EVENTS,
    normalize_events,
)


def test_normalizes_and_sorts_events_by_sample_index() -> None:
    out = normalize_events([
        {"sampleIndex": 2, "action": "release"},
        {"sampleIndex": 1, "action": "grasp", "forceN": 20},
        {"sampleIndex": 1, "action": "grasp", "forceN": 0},
    ], 3)
    assert out == [
        {"sampleIndex": 1, "action": "grasp", "forceN": 20.0},
        {"sampleIndex": 1, "action": "grasp", "forceN": 0.0},
        {"sampleIndex": 2, "action": "release"},
    ]
    assert normalize_events(None, 2) == []
    assert normalize_events([], 2) == []
    assert GRASP_FORCE_MAX_N == 40.0


def test_accepts_force_boundaries_and_ignores_extra_fields() -> None:
    out = normalize_events([
        {"sampleIndex": 0, "action": "grasp", "forceN": 0, "extra": "x"},
        {"sampleIndex": 1, "action": "grasp", "forceN": 40},
        {"sampleIndex": 2, "action": "release", "forceN": None, "extra": 1},
    ], 3)
    assert out == [
        {"sampleIndex": 0, "action": "grasp", "forceN": 0.0},
        {"sampleIndex": 1, "action": "grasp", "forceN": 40.0},
        {"sampleIndex": 2, "action": "release"},
    ]


@pytest.mark.parametrize("raw", [
    "nope",
    {"sampleIndex": 0},
    [None],
    [{"sampleIndex": 0, "action": "pinch", "forceN": 10}],
    [{"sampleIndex": -1, "action": "grasp", "forceN": 10}],
    [{"sampleIndex": 2, "action": "grasp", "forceN": 10}],
    [{"sampleIndex": True, "action": "grasp", "forceN": 10}],
    [{"sampleIndex": 1.0, "action": "grasp", "forceN": 10}],
    [{"sampleIndex": "1", "action": "grasp", "forceN": 10}],
    [{"sampleIndex": 0, "action": "grasp"}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": None}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": True}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": "20"}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": float("nan")}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": float("inf")}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": -1}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": 40.1}],
    [{"sampleIndex": 0, "action": "grasp", "forceN": 10 ** 400}],
    [{"sampleIndex": 0, "action": "release", "forceN": 0}],
])
def test_rejects_malformed_events(raw) -> None:
    with pytest.raises(ValueError) as exc:
        normalize_events(raw, 2)
    assert str(exc.value)


def test_rejects_too_many_events_and_empty_sample_list() -> None:
    raw = [{"sampleIndex": 0, "action": "release"}] * (MAX_TRAJECTORY_EVENTS + 1)
    with pytest.raises(ValueError, match=str(MAX_TRAJECTORY_EVENTS)):
        normalize_events(raw, 2)
    with pytest.raises(ValueError):
        normalize_events([{"sampleIndex": 0, "action": "release"}], 0)
