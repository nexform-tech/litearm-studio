"""User-data directory resolution and legacy config migration for litearm-studio.

Trajectories and waypoints are operator content, not configuration, so they live
under the platform's per-user data directory instead of ``$XDG_CONFIG_HOME``:

* Linux/other POSIX: ``$XDG_DATA_HOME/litearm-studio`` or
  ``~/.local/share/litearm-studio``;
* macOS: ``~/Library/Application Support/litearm-studio``;
* Windows: ``%LOCALAPPDATA%\\litearm-studio`` or
  ``~/AppData/Local/litearm-studio``.

Before this module existed both stores lived under the config directory
(``$XDG_CONFIG_HOME/litearm-studio`` or ``~/.config/litearm-studio``) on every
platform.  :func:`legacy_config_dir`, :func:`legacy_store_path` and
:func:`migrate_legacy_file` move existing operator files once so upgrading does
not lose them.
"""
from __future__ import annotations

import logging
import os
import sys
import tempfile
from pathlib import Path
from typing import Optional, Tuple

log = logging.getLogger("litearm_studio_daemon.paths")

#: Environment override for the per-user state directory (bridge owner records,
#: device locks). Tests and operators who keep state elsewhere use it.
STATE_DIR_ENV = "LITEARM_STUDIO_STATE_DIR"


def data_dir_choice(platform: str, os_name: str) -> Tuple[Optional[str], Tuple[str, ...], Tuple[str, ...]]:
    """``(base env var, base fallback parts, trailing parts)`` for user data.

    Split out from :func:`default_data_dir` so the platform table is testable
    without monkeypatching the running platform's ``Path`` flavour (mirrors
    ``obs.handlers.log_dir_choice``).
    """
    if platform == "darwin":
        return (None, ("Library", "Application Support"), ("litearm-studio",))
    if os_name == "nt":
        return ("LOCALAPPDATA", ("AppData", "Local"), ("litearm-studio",))
    return ("XDG_DATA_HOME", (".local", "share"), ("litearm-studio",))


def default_data_dir() -> Path:
    """Per-user data directory for litearm-studio, following OS conventions."""
    env_name, fallback, trailing = data_dir_choice(sys.platform, os.name)
    if env_name:
        base = os.environ.get(env_name, "").strip()
        if base:
            return Path(base).expanduser().joinpath(*trailing)
    return Path.home().joinpath(*fallback).joinpath(*trailing)


def default_state_dir() -> Path:
    """Per-user state directory (Linux: ``$XDG_STATE_HOME/litearm-studio``)."""
    override = (os.environ.get(STATE_DIR_ENV) or "").strip()
    if override:
        return Path(override).expanduser()
    home = Path.home()
    if sys.platform == "darwin":
        return home / "Library" / "Application Support" / "litearm-studio"
    if os.name == "nt":
        base = (os.environ.get("LOCALAPPDATA") or "").strip()
        root = Path(base).expanduser() if base else home / "AppData" / "Local"
        return root / "litearm-studio"
    base = (os.environ.get("XDG_STATE_HOME") or "").strip()
    root = Path(base).expanduser() if base else home / ".local" / "state"
    return root / "litearm-studio"


def legacy_config_dir() -> Path:
    """The config directory where trajectories/waypoints used to live."""
    base = os.environ.get("XDG_CONFIG_HOME", "").strip()
    root = Path(base).expanduser() if base else Path.home() / ".config"
    return root / "litearm-studio"


def legacy_store_path(filename: str) -> Path:
    """Legacy location of a store file (see :func:`legacy_config_dir`)."""
    return legacy_config_dir() / filename


def migrate_legacy_file(new_path: Path, legacy_path: Path) -> bool:
    """Move ``legacy_path`` to ``new_path`` when the new file does not exist yet.

    Writes the new file atomically (temp file in the destination directory +
    ``os.replace``) and removes the legacy file best-effort.  Returns ``True``
    when the legacy file was migrated; missing/unreadable/write-failed files
    return ``False`` and leave the legacy file in place.
    """
    if new_path.exists():
        return False
    try:
        data = legacy_path.read_bytes()
    except FileNotFoundError:
        return False
    except OSError as exc:
        log.warning("读不了旧位置的存储文件 %s (未迁移): %s", legacy_path, exc)
        return False
    try:
        new_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(new_path.parent),
                                   prefix=f".{new_path.name}.",
                                   suffix=".migrate")
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, new_path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    except OSError as exc:
        log.warning("无法把旧存储文件 %s 迁移到 %s: %s",
                    legacy_path, new_path, exc)
        return False
    try:
        legacy_path.unlink()
    except OSError as exc:
        log.warning("已迁移 %s 到 %s，但无法删除旧文件: %s",
                    legacy_path, new_path, exc)
    log.info("已把存储文件从 %s 迁移到 %s", legacy_path, new_path)
    return True
