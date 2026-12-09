"""`/api/update` 的传输层单测 —— 状态读取、手动检查的副作用与同源判据。

更新检查本身在 `test_updates.py` 里测; 这里只关心 HTTP 这一层: 状态怎么送给页面,
"检查一次"怎么投进去, 以及别的网页为什么不能投。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict

import pytest
from fastapi.testclient import TestClient

from litearm_studio_daemon.server import create_app
from litearm_studio_daemon.session import Session

VERSION = "9.9.9-test"


class FakeUpdater:
    """只记录被调了几次, 不真的出网 —— 这组用例不该依赖发布源。"""

    def __init__(self, state: Dict[str, Any]) -> None:
        self._state = state
        self.started = 0
        self.stopped = 0
        self.checks = 0

    def state(self) -> Dict[str, Any]:
        return dict(self._state)

    def check_async(self) -> bool:
        self.checks += 1
        return True

    def start(self) -> None:
        self.started += 1

    def stop(self) -> None:
        self.stopped += 1


def _state(**overrides) -> Dict[str, Any]:
    state = {
        "enabled": True,
        "reason": None,
        "current": "0.26.1",
        "distribution": "portable",
        "platform": "windows-amd64",
        "status": "available",
        "lastCheckedAt": "2026-12-09T08:00:00Z",
        "latest": {"version": "0.27.0", "notesUrl": "https://example.test/notes",
                   "size": 21897752, "kind": "exe", "required": False},
        "required": False,
        "error": None,
    }
    state.update(overrides)
    return state


def _app(updater=None):
    session = Session(port_finder=lambda: None)
    app = create_app(session, version=VERSION, repo_dist=Path("/nonexistent-ui"),
                     updater=updater)
    return session, app


def test_get_update_returns_the_daemon_state():
    updater = FakeUpdater(_state())
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            payload = client.get("/api/update").json()
    finally:
        session.close()

    assert payload["ok"] is True
    assert payload["status"] == "available"
    assert payload["latest"]["version"] == "0.27.0"
    assert payload["current"] == "0.26.1"


def test_the_lifespan_starts_and_stops_the_updater():
    """检查是后台线程; 启动与收尾都要经过 lifespan, 不能靠页面来触发/结束。"""
    updater = FakeUpdater(_state())
    session, app = _app(updater)
    try:
        with TestClient(app):
            assert updater.started == 1
        assert updater.stopped == 1
    finally:
        session.close()


def test_post_check_triggers_one_check():
    updater = FakeUpdater(_state(status="checking", latest=None))
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            payload = client.post("/api/update/check").json()
    finally:
        session.close()

    assert updater.checks == 1
    assert payload["ok"] is True
    assert payload["status"] == "checking"


def test_a_cross_origin_check_is_refused():
    """一次检查会出网; 别的网页不该能反复让本机发请求 (与 `/api/export` 同一判据)。"""
    updater = FakeUpdater(_state())
    session, app = _app(updater)
    try:
        with TestClient(app) as client:
            response = client.post(
                "/api/update/check",
                headers={"origin": "http://evil.example", "host": "127.0.0.1:8765"})
    finally:
        session.close()

    assert response.status_code == 403
    assert response.json()["error"] == "cross-origin"
    assert updater.checks == 0


def test_without_an_updater_the_state_is_disabled_but_still_answerable():
    """测试 / 嵌入形态没有注入更新器: 设置页仍要能显示"为什么没有检查"。"""
    session, app = _app(updater=None)
    try:
        with TestClient(app) as client:
            payload = client.get("/api/update").json()
            check = client.post("/api/update/check").json()
    finally:
        session.close()

    assert payload["ok"] is True
    assert payload["enabled"] is False
    assert payload["status"] == "disabled"
    assert payload["current"] == VERSION
    assert check["ok"] is True
    assert check["status"] == "disabled"
