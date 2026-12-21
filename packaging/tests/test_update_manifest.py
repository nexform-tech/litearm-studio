"""Tests for `packaging/update_manifest.py`.

The module is loaded by path for the same reason as `test_build.py`: the directory
is called `packaging`, which would shadow the PyPI package of that name.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import pathlib

import pytest

from litearm_studio_daemon import updates

ROOT = pathlib.Path(__file__).resolve().parents[2]
MANIFEST_PY = ROOT / "packaging" / "update_manifest.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("litearm_studio_update_manifest",
                                                  MANIFEST_PY)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


manifest = _load_module()


def _asset(tmp_path: pathlib.Path, name: str = "litearm-studio-0.27.0-linux-amd64",
           body: bytes = b"release bytes") -> pathlib.Path:
    path = tmp_path / name
    path.write_bytes(body)
    return path


def test_manifest_describes_the_exact_asset_bytes(tmp_path):
    asset = _asset(tmp_path)

    doc = manifest.build_manifest(
        version="v0.27.0", platform="linux-amd64", kind="exe", asset=asset)

    assert doc["schema"] == 1
    assert doc["version"] == "0.27.0"
    assert doc["tag"] == "v0.27.0"
    assert doc["platform"] == "linux-amd64"
    assert doc["kind"] == "exe"
    assert doc["channel"] == "stable"
    assert doc["asset"]["name"] == asset.name
    assert doc["asset"]["sha256"] == hashlib.sha256(b"release bytes").hexdigest()
    assert doc["asset"]["size"] == len(b"release bytes")


def test_default_urls_follow_the_release_tag(tmp_path):
    doc = manifest.build_manifest(
        version="0.27.1", platform="windows-amd64", kind="exe",
        asset=_asset(tmp_path, "litearm-studio-0.27.1-windows-amd64.exe"))

    assert doc["notesUrl"] == (
        "https://github.com/nexform-tech/litearm-studio/releases/tag/v0.27.1")
    assert doc["asset"]["url"] == (
        "https://github.com/nexform-tech/litearm-studio/releases/download/v0.27.1/"
        "litearm-studio-0.27.1-windows-amd64.exe")


def test_a_mirror_can_override_the_asset_and_notes_urls(tmp_path):
    doc = manifest.build_manifest(
        version="0.27.0", platform="linux-amd64-deb", kind="deb",
        asset=_asset(tmp_path, "litearm-studio_0.27.0_amd64.deb"),
        asset_url="https://cdn.example.test/litearm-studio_0.27.0_amd64.deb",
        notes_url="https://docs.example.test/litearm/0.27.0")

    assert doc["asset"]["url"] == (
        "https://cdn.example.test/litearm-studio_0.27.0_amd64.deb")
    assert doc["notesUrl"] == "https://docs.example.test/litearm/0.27.0"


def test_minimum_version_is_reserved_but_validated(tmp_path):
    doc = manifest.build_manifest(
        version="0.27.0", platform="windows-amd64", kind="exe",
        asset=_asset(tmp_path, "litearm-studio-0.27.0-windows-amd64.exe"),
        minimum="v0.26.0")
    assert doc["minimumVersion"] == "0.26.0"

    with pytest.raises(SystemExit):
        manifest.build_manifest(
            version="0.27.0", platform="windows-amd64", kind="exe",
            asset=_asset(tmp_path, "litearm-studio-0.27.0-windows-amd64.exe"),
            minimum="soon")


def test_minimum_version_cannot_exceed_the_release_version(tmp_path):
    """最低版本高于本次发布 = 装完也仍低于最低版本: 客户端会被永久锁死运动。"""
    asset = _asset(tmp_path, "litearm-studio-0.27.0-windows-amd64.exe")

    # 等于发布版本是合法的 (强制所有旧版本升到本次发布)。
    assert manifest.build_manifest(
        version="0.27.0", platform="windows-amd64", kind="exe", asset=asset,
        minimum="0.27.0")["minimumVersion"] == "0.27.0"

    with pytest.raises(SystemExit):
        manifest.build_manifest(
            version="0.27.0", platform="windows-amd64", kind="exe", asset=asset,
            minimum="0.28.0")


def test_platform_and_kind_must_agree(tmp_path):
    """A deb manifest with an exe platform key would be fetched by the wrong clients."""
    asset = _asset(tmp_path, "litearm-studio_0.27.0_amd64.deb")
    with pytest.raises(SystemExit):
        manifest.build_manifest(version="0.27.0", platform="linux-amd64",
                                kind="deb", asset=asset)
    with pytest.raises(SystemExit):
        manifest.build_manifest(version="0.27.0", platform="linux-amd64-deb",
                                kind="exe", asset=asset)


@pytest.mark.parametrize("version", ["", "v", "0.27", "0.27.0-rc1", "nightly"])
def test_bad_versions_are_refused(tmp_path, version):
    with pytest.raises(SystemExit):
        manifest.build_manifest(
            version=version, platform="windows-amd64", kind="exe",
            asset=_asset(tmp_path, "litearm-studio-x-windows-amd64.exe"))


def test_a_missing_asset_fails_before_writing_anything(tmp_path):
    out = tmp_path / "latest.json"
    with pytest.raises(SystemExit):
        manifest.main([
            "--version", "0.27.0", "--platform", "windows-amd64", "--kind", "exe",
            "--asset", str(tmp_path / "missing.exe"), "--out", str(out)])
    assert not out.exists()


def test_main_writes_the_manifest_the_updater_parses(tmp_path):
    asset = _asset(tmp_path, "litearm-studio-0.27.0-windows-amd64.exe")
    out = tmp_path / "latest-windows-amd64.json"

    assert manifest.main([
        "--version", "v0.27.0", "--platform", "windows-amd64", "--kind", "exe",
        "--asset", str(asset), "--out", str(out)]) == 0

    doc = json.loads(out.read_text(encoding="utf-8"))
    assert doc["version"] == "0.27.0"
    assert doc["asset"]["sha256"] == hashlib.sha256(b"release bytes").hexdigest()
    assert out.read_text(encoding="utf-8").endswith("\n")


def test_urls_the_updater_would_reject_are_refused_at_generation(tmp_path):
    asset = _asset(tmp_path, "litearm-studio_0.27.0_amd64.deb")

    # 客户端只接受 HTTPS; 生成器提前用同一条判据。
    with pytest.raises(SystemExit):
        manifest.build_manifest(
            version="0.27.0", platform="linux-amd64-deb", kind="deb", asset=asset,
            asset_url="http://cdn.example.test/litearm-studio_0.27.0_amd64.deb")
    # asset.url 的最后一段必须就是 asset.name; 客户端会拒绝不一致的地址。
    with pytest.raises(SystemExit):
        manifest.build_manifest(
            version="0.27.0", platform="linux-amd64-deb", kind="deb", asset=asset,
            asset_url="https://cdn.example.test/other-name.deb")
    with pytest.raises(SystemExit):
        manifest.build_manifest(
            version="0.27.0", platform="linux-amd64-deb", kind="deb", asset=asset,
            notes_url="http://docs.example.test/litearm/0.27.0")


def test_arm64_deb_manifest_uses_the_arm64_platform_key(tmp_path):
    """The arm64 leg writes its own manifest under `linux-arm64-deb`.

    The updater derives the platform key from `platform.machine()` (`aarch64` ->
    `arm64`) and looks for `latest-linux-arm64-deb.json`; the asset it describes
    has to be the arm64 `.deb`, not the amd64 one.
    """
    asset = _asset(tmp_path, "litearm-studio_0.27.0_arm64.deb")

    doc = manifest.build_manifest(
        version="0.27.0", platform="linux-arm64-deb", kind="deb", asset=asset)

    assert doc["platform"] == "linux-arm64-deb"
    assert doc["kind"] == "deb"
    assert doc["asset"]["name"] == "litearm-studio_0.27.0_arm64.deb"
    assert doc["asset"]["url"].endswith(
        "/v0.27.0/litearm-studio_0.27.0_arm64.deb")


def test_merge_combines_per_platform_manifests_into_one(tmp_path):
    windows = tmp_path / "latest-windows-amd64.json"
    deb = tmp_path / "latest-linux-amd64-deb.json"
    assert manifest.main([
        "--version", "v0.27.0", "--platform", "windows-amd64", "--kind", "exe",
        "--asset", str(_asset(tmp_path, "litearm-studio-0.27.0-windows-amd64.exe")),
        "--out", str(windows)]) == 0
    assert manifest.main([
        "--version", "v0.27.0", "--platform", "linux-amd64-deb", "--kind", "deb",
        "--asset", str(_asset(tmp_path, "litearm-studio_0.27.0_amd64.deb")),
        "--out", str(deb)]) == 0
    out = tmp_path / "latest.json"

    assert manifest.main(["--merge", str(windows), str(deb), "--out", str(out)]) == 0

    doc = json.loads(out.read_text(encoding="utf-8"))
    assert doc["schema"] == 2
    assert doc["version"] == "0.27.0"
    assert doc["tag"] == "v0.27.0"
    assert doc["minimumVersion"] is None
    assert sorted(doc["platforms"]) == ["linux-amd64-deb", "windows-amd64"]
    assert doc["platforms"]["linux-amd64-deb"]["kind"] == "deb"
    assert doc["platforms"]["windows-amd64"]["asset"]["name"] == (
        "litearm-studio-0.27.0-windows-amd64.exe")
    assert "platform" not in doc and "asset" not in doc
    # 生成器写出的形状必须是 daemon 更新器认得的。
    parsed = updates.parse_manifest(
        out.read_bytes(), platform="linux-amd64-deb", kind="deb")
    assert parsed.asset_name == "litearm-studio_0.27.0_amd64.deb"


def test_merge_refuses_manifests_from_different_releases(tmp_path):
    one = tmp_path / "latest-windows-amd64.json"
    other = tmp_path / "latest-linux-amd64.json"
    assert manifest.main([
        "--version", "0.27.0", "--platform", "windows-amd64", "--kind", "exe",
        "--asset", str(_asset(tmp_path, "litearm-studio-0.27.0-windows-amd64.exe")),
        "--out", str(one)]) == 0
    assert manifest.main([
        "--version", "0.28.0", "--platform", "linux-amd64", "--kind", "exe",
        "--asset", str(_asset(tmp_path, "litearm-studio-0.28.0-linux-amd64")),
        "--out", str(other)]) == 0

    with pytest.raises(SystemExit):
        manifest.main([
            "--merge", str(one), str(other), "--out", str(tmp_path / "latest.json")])
