# Vendored isomorphic teleoperation reference

The daemon supervises the reference leader/follower workers as child processes. The files
under this directory are copied from
[`nexform-tech/litearm-teleop-isomorphic`](https://github.com/nexform-tech/litearm-teleop-isomorphic)
at commit `e2d7f8902b44d6e69a256824fe0bb2a61c62a654` (2026-12-24, branch
`fix/master-loss-ends-teleop`, rebased on `main` at `3ff6287135ca0d82120c776b06bcfe188f43f20f`):

| Path | Source |
| --- | --- |
| `ref/{arm_worker,grip_worker,arm_sdk,link,ports,record,safety,servo,settings,wall,wire}.py` | `liteteleop/` core modules (the PyQt GUI and CLI entry point are not copied) |
| `ref/_vendor/litearm/` | `liteteleop/_vendor/litearm/` (see its own `VENDORED.md`) |
| `litegrip/` | `litegrip/` (see its own `VENDORED.md`) |

`ref/_vendor/__init__.py` is an empty marker added so setuptools ships the nested package;
it is the only file not taken verbatim from the source repository.

Only the worker child processes (`worker.py`) import these modules. The daemon process keeps
using the SDK copies installed from Studio's own `sdk/` submodules, so the two never share a
`sys.path` or replace each other's loaded `litearm` / `litegrip`.

## Local divergence

- `ref/arm_worker.py`: `emergency_stop()` sets an `_estop_latched` flag first (also when
  not connected) that makes `_run_teleop()`'s `finally` and `_teardown()` skip
  `servo.hold_at_current()` (`movej`), suppresses the expected post-E-STOP teleop-error
  log, and passes an `is_estopped` guard to `servo.align_to_master()` /
  `servo.follow()`. An explicit `set_teleop(True, ...)` clears the latch.
- `ref/servo.py`: `follow()` and `align_to_master()` accept an optional
  `is_estopped` callable (default `None`, preserving upstream behavior). When it returns
  true, post-E-STOP error paths skip `hold_at_current()` (`movej`) and alignment skips
  `arm.movej`, so teardown/errors cannot undo the E-STOP / re-enable axes.

Re-apply these changes when re-vendoring.

## Re-vendoring

Update the commit above and copy the same files from that commit. Check `ref/_vendor/litearm/VENDORED.md`
and `litegrip/VENDORED.md` for their upstream pins and tree-hash recipes, and run
`daemon/tests/test_teleop.py`.
