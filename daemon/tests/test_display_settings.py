"""界面时间显示设置 —— 落盘 (与端口无关)、校验, 以及 `/api/display-settings` 两条路由。

PR #306 review 的判据：设置不能只放 `localStorage`（按页面源隔离），daemon 换端口
（8765 被占用 → 8766/8767）或重启后还要认得操作员选过的时区与小时制。这里既量
`DisplaySettingsStore` 的文件读写/坏文件容错，也量两个指向同一路径的 app 实例
（模拟 daemon 换端口/重启）能读到对方写下的那份设置。
"""
from __future__ import annotations

import contextlib
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from litearm_studio_daemon import display_settings_store
from litearm_studio_daemon.display_settings_store import (
    MAX_BODY_BYTES,
    DisplaySettingsStore,
    default_store_path,
    validate_settings,
)
from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session

VERSION = "9.9.9-test"
SHANGHAI = {"timeZone": "Asia/Shanghai", "hour12": False}


# ------------------------------------------------------------ 文件位置与存取

def test_default_store_follows_the_env_override(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(display_settings_store.STORE_ENV, str(tmp_path / "custom.json"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    assert default_store_path() == tmp_path / "custom.json"


def test_default_store_follows_xdg_config_home(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(display_settings_store.STORE_ENV, raising=False)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    assert (default_store_path()
            == tmp_path / "cfg" / "litearm-studio" / "display-settings.json")


def test_default_store_falls_back_to_home_config(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(display_settings_store.STORE_ENV, raising=False)
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    assert default_store_path() == home / ".config" / "litearm-studio" / "display-settings.json"


def test_store_round_trips_settings(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "display-settings.json"
    DisplaySettingsStore(path).save({"timeZone": " Asia/Tokyo ", "hour12": True})
    # 另一个实例读同一份文件 —— "重启/换端口之后还在"那条要求。
    assert DisplaySettingsStore(path).load() == {"timeZone": "Asia/Tokyo", "hour12": True}
    assert json.loads(path.read_text(encoding="utf-8")) == {
        "timeZone": "Asia/Tokyo", "hour12": True,
    }


def test_store_returns_none_when_the_file_is_missing(tmp_path: Path) -> None:
    assert DisplaySettingsStore(tmp_path / "missing.json").load() is None


def test_store_reads_corrupt_json_as_unset_without_losing_the_file(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "display-settings.json"
    path.write_text("{ 这不是 JSON", encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.display_settings_store"):
        assert DisplaySettingsStore(path).load() is None
    assert path.read_text(encoding="utf-8") == "{ 这不是 JSON"
    assert any("display-settings.json" in record.message for record in caplog.records)


@pytest.mark.parametrize("stored", [
    "not an object",
    {"timeZone": 5, "hour12": False},
    {"timeZone": "UTC", "hour12": "yes"},
    {"timeZone": "x" * 129, "hour12": False},
])
def test_store_reads_an_invalid_shape_as_unset(
        tmp_path: Path, stored, caplog: pytest.LogCaptureFixture) -> None:
    path = tmp_path / "display-settings.json"
    path.write_text(json.dumps(stored), encoding="utf-8")
    with caplog.at_level("WARNING", logger="litearm_studio_daemon.display_settings_store"):
        assert DisplaySettingsStore(path).load() is None
    assert path.exists()


def test_save_failure_propagates_and_leaves_no_temp_file(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "display-settings.json"
    path.write_text('{"timeZone":null,"hour12":false}\n', encoding="utf-8")

    def boom(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(display_settings_store.os, "replace", boom)
    with pytest.raises(OSError):
        DisplaySettingsStore(path).save(SHANGHAI)
    # 原文件没被半截写入, 临时文件也清掉了。
    assert path.read_text(encoding="utf-8") == '{"timeZone":null,"hour12":false}\n'
    assert sorted(p.name for p in tmp_path.iterdir()) == ["display-settings.json"]


def test_validate_settings_normalizes_and_drops_unknown_fields() -> None:
    assert validate_settings({"timeZone": "  UTC  ", "hour12": True, "junk": 1}) == {
        "timeZone": "UTC", "hour12": True,
    }
    assert validate_settings({"timeZone": "   ", "hour12": False}) == {
        "timeZone": None, "hour12": False,
    }
    assert validate_settings({"timeZone": None}) == {"timeZone": None, "hour12": False}


@pytest.mark.parametrize("value", [
    None, [], "UTC", 1,
    {"timeZone": 1, "hour12": False},
    {"timeZone": "UTC", "hour12": 1},
    {"timeZone": "x" * 129, "hour12": False},
])
def test_validate_settings_rejects_malformed_values(value) -> None:
    with pytest.raises(ValueError):
        validate_settings(value)


# ------------------------------------------------------- `/api/display-settings`

@contextlib.contextmanager
def _client(store, **kwargs):
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"),
                     display_settings=store, **kwargs)
    try:
        with TestClient(app) as client:
            yield client
    finally:
        session.close()


def test_api_get_returns_unset_and_creates_no_file(tmp_path: Path) -> None:
    path = tmp_path / "display-settings.json"
    with _client(DisplaySettingsStore(path)) as client:
        response = client.get("/api/display-settings")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "settings": None}
    assert response.headers["cache-control"] == "no-store"
    assert not path.exists()


def test_api_put_then_get_round_trips_and_persists_across_ports(tmp_path: Path) -> None:
    path = tmp_path / "display-settings.json"
    with _client(DisplaySettingsStore(path)) as client:
        saved = client.put("/api/display-settings", json=SHANGHAI)
        assert saved.status_code == 200
        assert saved.json() == {"ok": True, "settings": SHANGHAI}
        loaded = client.get("/api/display-settings")
    assert loaded.json() == {"ok": True, "settings": SHANGHAI}
    # 新进程 / 新端口: 同一份配置目录还能读到。
    with _client(DisplaySettingsStore(path)) as other:
        again = other.get("/api/display-settings")
    assert again.json() == {"ok": True, "settings": SHANGHAI}


@pytest.mark.parametrize("headers", [
    {"origin": "http://evil.example"},
    {"origin": "http://127.0.0.1:9999"},
])
def test_api_rejects_cross_origin_reads_and_writes(
        tmp_path: Path, headers: dict) -> None:
    path = tmp_path / "display-settings.json"
    with _client(DisplaySettingsStore(path)) as client:
        get = client.get("/api/display-settings", headers=headers)
        put = client.put("/api/display-settings", json=SHANGHAI, headers=headers)
    assert get.status_code == 403
    assert put.status_code == 403
    assert not path.exists()


def test_api_accepts_same_origin_and_no_origin(tmp_path: Path) -> None:
    path = tmp_path / "display-settings.json"
    with _client(DisplaySettingsStore(path)) as client:
        same = client.put("/api/display-settings", json=SHANGHAI,
                          headers={"origin": "http://127.0.0.1:8765",
                                   "host": "127.0.0.1:8765"})
        script = client.get("/api/display-settings")
    assert same.status_code == 200
    assert script.status_code == 200


def test_api_rejects_bad_json_and_bad_shape(tmp_path: Path) -> None:
    path = tmp_path / "display-settings.json"
    with _client(DisplaySettingsStore(path)) as client:
        bad_json = client.put("/api/display-settings", content=b"{",
                              headers={"content-type": "application/json"})
        bad_shape = client.put("/api/display-settings", json={"timeZone": 5})
    assert bad_json.status_code == 400
    assert bad_json.json()["error"] == "bad-json"
    assert bad_shape.status_code == 400
    assert bad_shape.json()["error"] == "bad-request"
    assert not path.exists()


def test_api_rejects_an_oversized_body(tmp_path: Path) -> None:
    path = tmp_path / "display-settings.json"
    padding = b"x" * (MAX_BODY_BYTES + 1)
    with _client(DisplaySettingsStore(path)) as client:
        response = client.put("/api/display-settings", content=b"{" + padding)
    assert response.status_code == 413
    assert response.json()["error"] == "too-large"
    assert not path.exists()


def test_api_reports_write_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "display-settings.json"

    def boom(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(display_settings_store.os, "replace", boom)
    with _client(DisplaySettingsStore(path)) as client:
        response = client.put("/api/display-settings", json=SHANGHAI)
    assert response.status_code == 500
    assert response.json()["error"] == "write-failed"
