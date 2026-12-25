"""Hand-eye calibration over the ``handeye_studio`` library (submodule ``sdk/``).

The calibration algorithms, dataset parsing, board detection, solving and
export payload live in ``litearm-hand-eye-calibration``; this package only
adapts them to the daemon command contract. Keep it thin: no calibration
maths belongs here.
"""
from .session import HandeyeError, HandeyeSession, is_handeye_command

__all__ = ["HandeyeError", "HandeyeSession", "is_handeye_command"]
