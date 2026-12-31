"""Hand-eye calibration over the ``handeye_studio`` library (submodule ``sdk/``).

The calibration algorithms, dataset parsing, board detection, solving and
export payload live in ``litearm-hand-eye-calibration``; this package only
adapts them to the daemon command contract. Keep it thin: no calibration
maths belongs here.

The command prefix check is importable without ``handeye_studio`` so the
daemon can start and report the feature as unavailable when the library is
missing; the session classes load it lazily.
"""
from typing import Any

PREFIX = "handeye."


def is_handeye_command(method: Any) -> bool:
    return isinstance(method, str) and method.startswith(PREFIX)


def __getattr__(name: str) -> Any:
    if name in ("HandeyeError", "HandeyeSession"):
        from . import session

        return getattr(session, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = ["HandeyeError", "HandeyeSession", "is_handeye_command"]
