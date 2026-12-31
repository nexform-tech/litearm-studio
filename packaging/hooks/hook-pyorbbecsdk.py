"""Collect the Orbbec SDK runtime files without its examples and sample models."""
from __future__ import annotations

from pathlib import Path

from PyInstaller.utils.hooks import get_package_paths

_package_root, _package_dir = get_package_paths("pyorbbecsdk")
_pkg = Path(_package_dir)

binaries = []
for name in ("libOrbbecSDK.so.2", "OrbbecSDK.dll"):
    path = _pkg / name
    if path.is_file():
        binaries.append((str(path), "pyorbbecsdk"))
for path in sorted((_pkg / "extensions").rglob("*")):
    if path.is_file() and path.suffix.lower() in {".dll", ".so"}:
        binaries.append((str(path), f"pyorbbecsdk/extensions/{path.parent.name}"))

datas = []
for name in ("OrbbecSDKConfig.md", "OrbbecSDKConfig.xml"):
    path = _pkg / name
    if path.is_file():
        datas.append((str(path), "pyorbbecsdk"))
config = _pkg / "config"
if config.is_dir():
    for path in sorted(config.iterdir()):
        if path.is_file():
            datas.append((str(path), "pyorbbecsdk/config"))
