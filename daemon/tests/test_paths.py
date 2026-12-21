"""User-data 目录解析与旧配置目录迁移 (`litearm_studio_daemon.paths`)。"""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

from litearm_studio_daemon import paths


@pytest.mark.parametrize(("platform", "os_name", "expected"), [
    ("linux", "posix",
     ("XDG_DATA_HOME", (".local", "share"), ("litearm-studio",))),
    ("darwin", "posix",
     (None, ("Library", "Application Support"), ("litearm-studio",))),
    ("win32", "nt",
     ("LOCALAPPDATA", ("AppData", "Local"), ("litearm-studio",))),
])
def test_data_dir_choice_matches_platform_conventions(
        platform: str, os_name: str, expected) -> None:
    assert paths.data_dir_choice(platform, os_name) == expected


@pytest.mark.skipif(sys.platform == "darwin" or os.name == "nt",
                    reason="XDG_DATA_HOME is POSIX/Linux convention")
def test_default_data_dir_honors_xdg_data_home(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    assert (paths.default_data_dir()
            == tmp_path / "data" / "litearm-studio")


@pytest.mark.skipif(sys.platform == "darwin" or os.name == "nt",
                    reason="Linux/POSIX fallback path")
def test_default_data_dir_falls_back_to_home_local_share(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    assert (paths.default_data_dir()
            == home / ".local" / "share" / "litearm-studio")


def test_legacy_store_path_follows_xdg_config_home_and_falls_back(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    assert (paths.legacy_store_path("trajectories.json")
            == tmp_path / "cfg" / "litearm-studio" / "trajectories.json")
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    assert (paths.legacy_store_path("trajectories.json")
            == home / ".config" / "litearm-studio" / "trajectories.json")


def test_migrate_legacy_file_moves_content_and_removes_legacy(
        tmp_path: Path) -> None:
    new_path = tmp_path / "data" / "nested" / "trajectories.json"
    legacy = tmp_path / "cfg" / "trajectories.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_bytes(b'[{"id":"a"}]\n')
    assert paths.migrate_legacy_file(new_path, legacy) is True
    assert new_path.read_bytes() == b'[{"id":"a"}]\n'
    assert not legacy.exists()
    # 临时文件没有残留。
    assert sorted(p.name for p in new_path.parent.iterdir()) == ["trajectories.json"]


def test_migrate_legacy_file_leaves_existing_new_file_alone(
        tmp_path: Path) -> None:
    new_path = tmp_path / "trajectories.json"
    legacy = tmp_path / "legacy.json"
    new_path.write_bytes(b"new")
    legacy.write_bytes(b"legacy")
    assert paths.migrate_legacy_file(new_path, legacy) is False
    assert new_path.read_bytes() == b"new"
    assert legacy.read_bytes() == b"legacy"


def test_migrate_legacy_file_returns_false_when_legacy_is_missing(
        tmp_path: Path) -> None:
    new_path = tmp_path / "trajectories.json"
    assert paths.migrate_legacy_file(
        new_path, tmp_path / "missing.json") is False
    assert not new_path.exists()
