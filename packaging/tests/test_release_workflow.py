"""Pin the release workflow wiring for the arm64 Linux leg.

The workflow builds a second set of Linux artifacts on `ubuntu-22.04-arm`. No
Python test can observe whether the workflow passes `--arch arm64` to `deb.py`,
smoke-tests the arm64 `.deb`, or writes the arm64 update manifests. If any of
those steps drifts back to a hard-coded `amd64`, the release still succeeds and
publishes an arm64 executable under an amd64 package name, or with a manifest
no arm64 client will ever fetch. These tests read the workflow and the
release-notes template as text, before a release runs.
"""
from __future__ import annotations

import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
RELEASE_WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"
RELEASERC = ROOT / ".releaserc.json"


def _workflow_text() -> str:
    return RELEASE_WORKFLOW.read_text(encoding="utf-8")


def _matrix_leg(text: str, os_name: str) -> str:
    """The matrix `include` entry for one runner, from `- os:` to the next entry."""
    match = re.search(
        rf"^[ \t]*-\s+os:\s*{re.escape(os_name)}\s*$\n"
        rf"(?P<body>.*?)(?=^[ \t]*-\s+os:|^[ \t]*runs-on:)",
        text, re.MULTILINE | re.DOTALL)
    assert match is not None, f"release.yml has no package matrix leg for {os_name}"
    return match.group(0)


def test_the_package_matrix_builds_linux_for_amd64_and_arm64():
    text = _workflow_text()
    amd64 = _matrix_leg(text, "ubuntu-22.04")
    arm64 = _matrix_leg(text, "ubuntu-22.04-arm")

    for leg, suffix, arch in (
        (amd64, "linux-amd64", "amd64"),
        (arm64, "linux-arm64", "arm64"),
    ):
        assert re.search(rf"^[ \t]*suffix:\s*{re.escape(suffix)}\s*$", leg,
                         re.MULTILINE), leg
        assert re.search(rf"^[ \t]*arch:\s*{re.escape(arch)}\s*$", leg,
                         re.MULTILINE), leg
        assert re.search(r"^[ \t]*window_backend:\s*gtk\s*$", leg,
                         re.MULTILINE), leg


def test_the_arm64_deb_is_stamped_and_smoke_tested_as_arm64():
    text = _workflow_text()

    assert re.search(r'--arch\s+"?\$\{\{\s*matrix\.arch\s*\}\}"?', text), (
        "the Debian package step does not pass --arch ${{ matrix.arch }}; the "
        "package would be stamped amd64 regardless of the runner")
    assert re.search(
        r'upload/litearm-studio_\$\{VERSION#v\}_\$\{\{\s*matrix\.arch\s*\}\}\.deb',
        text), "the smoke test does not use the architecture-specific .deb name"
    assert "upload/litearm-studio_${VERSION#v}_amd64.deb" not in text, (
        "a hard-coded amd64 .deb name is back in the Linux steps")
    assert "upload/litearm-studio-${VERSION#v}-linux-amd64" not in text, (
        "a hard-coded amd64 artifact name is back in the Linux steps")


def test_the_linux_manifests_are_written_for_each_architecture():
    text = _workflow_text()

    for pattern, what in (
        (r'--platform\s+"?linux-\$\{\{\s*matrix\.arch\s*\}\}"?',
         "portable manifest platform key"),
        (r'--platform\s+"?linux-\$\{\{\s*matrix\.arch\s*\}\}-deb"?',
         "deb manifest platform key"),
        (r'--asset\s+"?upload/litearm-studio-\$\{VERSION#v\}-'
         r'\$\{\{\s*matrix\.suffix\s*\}\}"?',
         "portable asset"),
        (r'--asset\s+"?upload/litearm-studio_\$\{VERSION#v\}_'
         r'\$\{\{\s*matrix\.arch\s*\}\}\.deb"?',
         "deb asset"),
        (r'--out\s+"?upload/latest-linux-\$\{\{\s*matrix\.arch\s*\}\}\.json"?',
         "portable manifest output"),
        (r'--out\s+"?upload/latest-linux-\$\{\{\s*matrix\.arch\s*\}\}-deb\.json"?',
         "deb manifest output"),
    ):
        assert re.search(pattern, text), (
            f"release.yml does not wire the {what} to the matrix architecture")


def test_the_release_notes_name_both_architectures():
    doc = json.loads(RELEASERC.read_text(encoding="utf-8"))
    generator = next(
        entry for entry in doc["plugins"]
        if isinstance(entry, list)
        and entry[0] == "@semantic-release/release-notes-generator")
    template = generator[1]["writerOpts"]["headerPartial"]

    for asset in (
        "litearm-studio-{{version}}_amd64.deb",
        "litearm-studio-{{version}}_arm64.deb",
        "litearm-studio-{{version}}-linux-amd64",
        "litearm-studio-{{version}}-linux-arm64",
        "litearm-studio-{{version}}-windows-amd64.exe",
    ):
        assert asset in template, f"release notes do not name {asset}"
