"""Read state fields from an SDK `RobotState` or the dict wire shape."""
from __future__ import annotations

from typing import Any


def field(state: Any, name: str, default: Any = None) -> Any:
    if state is None:
        return default
    return state.get(name, default) if isinstance(state, dict) else getattr(state, name, default)


def flag(state: Any, name: str, default: bool = False) -> bool:
    value = field(state, name, None)
    return bool(default) if value is None else bool(value)
