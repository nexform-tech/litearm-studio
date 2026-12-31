"""Cross-process exclusive locks for real devices (arm serial port, gripper CAN).

The ownership registry only sees its own process; two Studio windows may run side
by side as long as they hold different devices.  An OS advisory lock per device id
adds the cross-process half.  The kernel releases it when the process exits, so a
crash cannot leave a stale record that blocks the next instance.
"""
from __future__ import annotations

import hashlib
import logging
import os
import threading
from pathlib import Path
from typing import Dict, Optional

from . import paths

log = logging.getLogger("litearm_studio_daemon.device_locks")

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]

try:
    import msvcrt
except ImportError:  # pragma: no cover - POSIX
    msvcrt = None  # type: ignore[assignment]


class DeviceLocks:
    """One exclusive OS lock per device id, held until `release` or process exit."""

    def __init__(self, directory: Optional[Path] = None) -> None:
        self._dir = (Path(directory) if directory is not None
                     else paths.default_state_dir() / "device-locks")
        self._lock = threading.Lock()
        self._fds: Dict[str, int] = {}

    def held(self, device_id: str) -> bool:
        with self._lock:
            return device_id in self._fds

    def acquire(self, device_id: str) -> bool:
        """Take `device_id`'s lock; False means another process holds it."""
        with self._lock:
            if device_id in self._fds:
                return True
            path = self._dir / f"{hashlib.sha256(device_id.encode('utf-8')).hexdigest()}.lock"
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
            except OSError as exc:
                # Missing lock infra must not block every connection.
                log.warning("无法打开设备锁 %s (%s); 本次不做跨实例独占", path, exc)
                return True
            if not self._try_lock(fd):
                os.close(fd)
                return False
            self._fds[device_id] = fd
            return True

    def release(self, device_id: str) -> None:
        with self._lock:
            fd = self._fds.pop(device_id, None)
            if fd is None:
                return
            try:
                self._unlock(fd)
            except OSError:
                log.debug("解锁设备锁失败 (关闭 fd 仍会释放)", exc_info=True)
            os.close(fd)

    @staticmethod
    def _try_lock(fd: int) -> bool:
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return True
            if msvcrt is not None:
                DeviceLocks._prepare_windows_lock(fd)
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return True
        except OSError:
            return False
        return True

    @staticmethod
    def _prepare_windows_lock(fd: int) -> None:
        if os.fstat(fd).st_size == 0:
            os.write(fd, b"\0")

    @staticmethod
    def _unlock(fd: int) -> None:
        if fcntl is not None:
            fcntl.flock(fd, fcntl.LOCK_UN)
        elif msvcrt is not None:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
