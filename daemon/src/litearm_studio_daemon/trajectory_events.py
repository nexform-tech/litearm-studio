"""Grasp/release events attached to taught trajectory samples.

Shared by the trajectory library (:mod:`trajectory_store`) and replay parameter
validation (:mod:`trajectory_replay`) so storage and the wire accept the same
shape and enforce the same bounds.

An event is attached to a **0-based sample index** (``sampleIndex``):

* ``grasp`` — close under force control; requires ``forceN`` in 0..40 N (the
  LiteGrip mechanical limit, same range as the gripper panel);
* ``release`` — open the jaws; carries no force.  Replay maps it to the
  daemon's ``gripper.open`` (``gripper.release`` is zero-torque, not opening).

Events are normalised to a stable order by sample index (keeping their listed
order for ties), so storage round-trips and replay order cannot drift apart.
"""
from __future__ import annotations

import math
from typing import Any, Dict, List

#: Allowed ``action`` values.
EVENT_ACTIONS = ("grasp", "release")
#: Target-force range for grasp events (matches ``gripper.constants.FORCE_MAX_N``
#: and the frontend gripper panel).
GRASP_FORCE_MIN_N = 0.0
GRASP_FORCE_MAX_N = 40.0
#: Hard cap on events per trajectory (keeps the stored/wire payload bounded).
MAX_TRAJECTORY_EVENTS = 1000


def _finite_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} 需数值")
    try:
        number = float(value)
    except OverflowError as exc:
        raise ValueError(f"{label} 需有限数值") from exc
    if not math.isfinite(number):
        raise ValueError(f"{label} 需有限数值")
    return number


def normalize_events(raw: Any, sample_count: int, *,
                     where: str = "轨迹") -> List[Dict[str, Any]]:
    """Validate and normalise ``events``; raise ``ValueError`` (Chinese reason).

    ``None`` means "no events".  The returned dicts use the wire/storage keys
    (``sampleIndex`` / ``action`` / optional ``forceN``), sorted by sample index.
    """
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError(f"{where}的 events 必须是数组")
    if len(raw) > MAX_TRAJECTORY_EVENTS:
        raise ValueError(
            f"{where}的夹爪事件不能超过 {MAX_TRAJECTORY_EVENTS} 个")
    if sample_count <= 0:
        raise ValueError(f"{where}没有可挂载夹爪事件的采样点")
    events: List[tuple] = []
    for index, item in enumerate(raw):
        label = f"{where}的 events[{index}]"
        if not isinstance(item, dict):
            raise ValueError(f"{label} 必须是对象")
        action = item.get("action")
        if action not in EVENT_ACTIONS:
            raise ValueError(f"{label}.action 必须是 grasp 或 release")
        sample_index = item.get("sampleIndex")
        if isinstance(sample_index, bool) or not isinstance(sample_index, int):
            raise ValueError(f"{label}.sampleIndex 需整数")
        if sample_index < 0 or sample_index >= sample_count:
            raise ValueError(
                f"{label}.sampleIndex 超出采样点范围 0..{sample_count - 1}")
        if action == "grasp":
            if item.get("forceN") is None:
                raise ValueError(f"{label}.forceN 是夹取事件必需的")
            force = _finite_number(item.get("forceN"), f"{label}.forceN")
            if not (GRASP_FORCE_MIN_N <= force <= GRASP_FORCE_MAX_N):
                raise ValueError(
                    f"{label}.forceN 需在 {GRASP_FORCE_MIN_N:g}.."
                    f"{GRASP_FORCE_MAX_N:g} N 之间 (收到 {force:g})")
            normalized: Dict[str, Any] = {
                "sampleIndex": int(sample_index),
                "action": "grasp",
                "forceN": force,
            }
        else:
            if item.get("forceN") is not None:
                raise ValueError(f"{label} 是 release 事件, 不接受 forceN")
            normalized = {"sampleIndex": int(sample_index), "action": "release"}
        events.append((index, normalized))
    events.sort(key=lambda pair: (pair[1]["sampleIndex"], pair[0]))
    return [event for _, event in events]
