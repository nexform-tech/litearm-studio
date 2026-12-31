"""SDK 运动锁与 `arm.move_timeout` 预算的共享辅助。

`session.py` 的普通运动命令与 `trajectory_replay.py` 的轨迹回放都通过 SDK 的
`_motion_serial`（RLock）串行正向运动，并在调用期间临时设置 `arm.move_timeout`。
放在这里是为了只维护一份实现。
"""
from __future__ import annotations

import contextlib
import logging
import threading
from typing import Any, Callable

log = logging.getLogger("litearm_studio_daemon.sdk_motion")


def positive_motion_lock(arm: Any) -> Any:
    """SDK 正向运动锁（`Arm._motion_serial`，RLock）；没有这把锁时返回 `None`。"""
    lock = getattr(arm, "_motion_serial", None)
    if lock is not None and isinstance(lock, type(threading.RLock())):
        return lock
    return None


def sdk_motion_lock(arm: Any) -> Any:
    """SDK 正向运动锁（`Arm._motion_serial`，RLock）；没有就退化为空上下文。

    SDK 的 `movej`/`movej_sync`/`move_l`/`move_path`/`home` 都用
    `_serialize_positive_motion` 持这把 RLock 包住整条运动（含 `_arrive`）。
    在这里再取一次同一把锁有两个目的:

    * 在途运动结束后再采样当前 q / 计算等待预算，而不是拿按下瞬间的旧值；
    * 临时改写 `arm.move_timeout` 的窗口与 SDK 调用互斥，避免并发改写。

    ⚠ 必须是 RLock（SDK 里就是）: 持锁后调 `arm.movej()` 会再次进入同一把锁。
    """
    lock = positive_motion_lock(arm)
    return lock if lock is not None else contextlib.nullcontext()


@contextlib.contextmanager
def exact_move_timeout(arm: Any, budget: float):
    """调用期间把 `arm.move_timeout` **精确**设为 `budget`（可高可低），结束恢复原值。

    调用方须持有 :func:`sdk_motion_lock`。轨迹回放的接近/保持用它给出与行程匹配的
    等待预算（可能低于 SDK 默认 15s，也可能高于它）。
    """
    had = hasattr(arm, "move_timeout")
    prev = getattr(arm, "move_timeout", None)
    try:
        setattr(arm, "move_timeout", float(budget))
    except Exception:  # noqa: BLE001 - 某些测试假臂不允许写属性
        log.debug("无法写入假臂的 move_timeout (忽略)", exc_info=True)
        yield
        return
    try:
        yield
    finally:
        if had:
            try:
                setattr(arm, "move_timeout", prev)
            except Exception:  # noqa: BLE001
                pass
        else:
            try:
                delattr(arm, "move_timeout")
            except Exception:  # noqa: BLE001
                pass


def call_with_move_timeout(arm: Any, budget: float,
                           fn: Callable[[], Any]) -> Any:
    """在 `arm.move_timeout` 至少为 `budget` 的情况下调用 `fn`，结束恢复原值。

    调用方须持有 :func:`sdk_motion_lock`。普通运动命令用它抬高等待预算（只升不降，
    尊重调用方已设置的更大值）。
    """
    had_timeout = hasattr(arm, "move_timeout")
    prev_timeout = getattr(arm, "move_timeout", None)
    try:
        current = float(prev_timeout)
    except (TypeError, ValueError):
        current = 0.0
    if budget > current:
        arm.move_timeout = budget
    try:
        return fn()
    finally:
        if had_timeout:
            arm.move_timeout = prev_timeout
        elif hasattr(arm, "move_timeout"):
            delattr(arm, "move_timeout")
