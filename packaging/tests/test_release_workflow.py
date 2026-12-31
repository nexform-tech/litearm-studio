"""Pin the release and preview workflow wiring for the arm64 Linux leg.

The release workflow builds a second set of Linux artifacts on `ubuntu-22.04-arm`.
No Python test can observe whether the workflow passes `--arch arm64` to `deb.py`,
smoke-tests the arm64 `.deb`, or writes the arm64 update manifests. If any of
those steps drifts back to a hard-coded `amd64`, the release still succeeds and
publishes an arm64 executable under an amd64 package name, or with a manifest
no arm64 client will ever fetch.

The preview workflow builds the same two Linux architectures on pull requests so
testers get installable `.deb` files before a release. It must stay a preview:
artifacts go to the workflow run, never to a GitHub release, and it must not use
the release signing key. These tests read the workflows and the release-notes
template as text, before a release runs.
"""
from __future__ import annotations

import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
RELEASE_WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"
PREVIEW_WORKFLOW = ROOT / ".github" / "workflows" / "package-preview.yml"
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


def _job_block(text: str, name: str) -> str:
    """The body of one job under `jobs:`, from its header to the next job."""
    match = re.search(
        rf"^  {re.escape(name)}:\s*$\n(?P<body>.*?)(?=^  [A-Za-z_][A-Za-z0-9_-]*:\s*$|\Z)",
        text, re.MULTILINE | re.DOTALL)
    assert match is not None, f"release.yml has no {name} job"
    return match.group(0)


def test_the_package_legs_hand_artifacts_to_one_publish_job():
    text = _workflow_text()
    package = _job_block(text, "package")
    publish = _job_block(text, "publish")

    assert "actions/upload-artifact@v4" in package
    assert "gh release upload" not in package
    assert "packaging/checksums.py" not in package
    assert "packaging/update_manifest.py" not in package
    assert "actions/download-artifact@v4" in publish
    assert "gh release upload" in publish
    assert re.search(r"^[ \t]*needs:\s*\[release,\s*package\]", publish, re.MULTILINE)


def test_the_publish_job_writes_one_checksum_file_and_one_manifest():
    publish = _job_block(_workflow_text(), "publish")

    assert "packaging/checksums.py upload" in publish
    for platform, kind, asset in (
        ("windows-amd64", "exe", "litearm-studio-${VERSION#v}-windows-amd64.exe"),
        ("linux-amd64", "exe", "litearm-studio-${VERSION#v}-linux-amd64"),
        ("linux-arm64", "exe", "litearm-studio-${VERSION#v}-linux-arm64"),
        ("linux-amd64-deb", "deb", "litearm-studio_${VERSION#v}_amd64.deb"),
        ("linux-arm64-deb", "deb", "litearm-studio_${VERSION#v}_arm64.deb"),
    ):
        assert f'write_manifest {platform} {kind} "{asset}"' in publish, (
            f"publish does not describe the {platform} artifact")
    assert '--merge "$legacy"/latest-*.json --out upload/latest.json' in publish
    assert 'manifests=(upload/latest.json upload/latest-*.json)' in publish
    assert '--sign "${manifests[@]}"' in publish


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
    assert "SHA256SUMS" in template, "release notes do not point at SHA256SUMS"
    assert ".sha256" not in template, (
        "release notes still mention the removed per-file .sha256 sidecars")


# ------------------------------------------------------------- preview package


def _preview_text() -> str:
    assert PREVIEW_WORKFLOW.is_file(), (
        f"{PREVIEW_WORKFLOW} is missing; pull requests have no installable "
        "preview artifacts")
    return PREVIEW_WORKFLOW.read_text(encoding="utf-8")


def _preview_matrix_leg(text: str, os_name: str) -> str:
    """The matrix `include` entry for one runner in the preview workflow."""
    match = re.search(
        rf"^[ \t]*-\s+os:\s*{re.escape(os_name)}\s*$\n"
        rf"(?P<body>.*?)(?=^[ \t]*-\s+os:|^[ \t]*runs-on:)",
        text, re.MULTILINE | re.DOTALL)
    assert match is not None, (
        f"package-preview.yml has no package matrix leg for {os_name}")
    return match.group(0)


def _trigger_block(text: str, name: str) -> str:
    """The body of one top-level workflow trigger (`on:` key)."""
    match = re.search(
        rf"^  {re.escape(name)}:(?P<body>.*?)"
        rf"(?=^  [A-Za-z_][A-Za-z0-9_-]*:|^[A-Za-z_][A-Za-z0-9_-]*:|\Z)",
        text, re.MULTILINE | re.DOTALL)
    assert match is not None, f"package-preview.yml has no {name} trigger"
    return match.group(0)


def test_the_preview_workflow_builds_linux_for_amd64_and_arm64():
    """The preview artifacts cover the same two Linux architectures as a release.

    Testers on a Jetson Orin need an arm64 `.deb`; keeping the x86-64 leg in the
    same matrix also catches a packaging regression on the existing artifact
    before it reaches a release.
    """
    text = _preview_text()

    assert re.search(r"^name:\s*Package preview\s*$", text, re.MULTILINE)
    for os_name, suffix, arch in (
        ("ubuntu-22.04", "linux-amd64", "amd64"),
        ("ubuntu-22.04-arm", "linux-arm64", "arm64"),
    ):
        leg = _preview_matrix_leg(text, os_name)
        assert re.search(rf"^[ \t]*suffix:\s*{re.escape(suffix)}\s*$", leg,
                         re.MULTILINE), leg
        assert re.search(rf"^[ \t]*arch:\s*{re.escape(arch)}\s*$", leg,
                         re.MULTILINE), leg
    assert re.search(r"runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}", text)


def test_the_preview_version_cannot_be_mistaken_for_a_release():
    """A preview `.deb` must sort below every release and identify its commit.

    `0.0.0~preview.<sha>` is below any real version in Debian's ordering, so
    installing a release later upgrades over the preview instead of being a
    downgrade. Both names `build.py` and `deb.py` read are set from it.
    """
    text = _preview_text()

    assert re.search(r"0\.0\.0~preview\.", text), (
        "the preview workflow does not stamp a 0.0.0~preview.<sha> version")
    env_lines = "\n".join(
        line for line in text.splitlines()
        if "GITHUB_ENV" in line or "VERSION=" in line)
    for variable in ("VERSION", "LITEARM_STUDIO_VERSION"):
        assert re.search(rf"\b{variable}=", env_lines), (
            f"package-preview.yml does not export {variable} to later steps")


def test_the_preview_deb_is_stamped_and_smoke_tested_per_architecture():
    """The preview package must match the runner that built it, like a release.

    Without `--arch ${{ matrix.arch }}` the arm64 runner would label its bundle
    `Architecture: amd64`, and without the arch-specific smoke path the arm64
    package would never be started on Ubuntu 24.04/26.04.
    """
    text = _preview_text()

    assert re.search(r'--arch\s+"?\$\{\{\s*matrix\.arch\s*\}\}"?', text), (
        "the preview Debian package step does not pass --arch ${{ matrix.arch }}")
    assert re.search(
        r'upload/litearm-studio_\$\{VERSION#v\}_\$\{\{\s*matrix\.arch\s*\}\}\.deb',
        text), "the preview smoke test does not use the architecture-specific .deb name"
    assert "upload/litearm-studio_${VERSION#v}_amd64.deb" not in text, (
        "a hard-coded amd64 .deb name is back in the preview Linux steps")
    assert "upload/litearm-studio-${VERSION#v}-linux-amd64" not in text, (
        "a hard-coded amd64 artifact name is back in the preview Linux steps")


def test_the_preview_uploads_artifacts_and_never_publishes_a_release():
    """Preview builds attach their files to the workflow run, not to a release.

    A pull-request build must not consume the release signing key or create a
    tag or GitHub release: that is semantic-release's job on the default branch.
    """
    text = _preview_text()

    assert re.search(r"uses:\s*actions/upload-artifact@v4", text), (
        "the preview workflow does not upload its artifacts")
    assert re.search(
        r"name:\s*['\"]?litearm-studio-\$\{\{\s*matrix\.suffix\s*\}\}-preview"
        r"['\"]?\s*$", text, re.MULTILINE), (
        "the preview artifact name does not follow litearm-studio-<suffix>-preview")
    assert re.search(
        r"path:\s*['\"]?litearm-studio/upload/\*['\"]?\s*$",
        text, re.MULTILINE), (
        "the preview artifact path is not litearm-studio/upload/*")

    for forbidden in (
        "gh release upload",
        "gh release create",
        "git tag",
        "LITEARM_STUDIO_UPDATE_SIGNING_KEY",
    ):
        assert forbidden not in text, (
            f"package-preview.yml must not publish a release; found {forbidden!r}")
    assert re.search(r"^permissions:\s*\n\s+contents:\s*read\s*$", text,
                     re.MULTILINE), (
        "package-preview.yml should declare contents: read only")
    assert not re.search(r"contents:\s*write", text), (
        "package-preview.yml must not request contents: write")


def test_the_preview_installs_the_same_sdk_submodules_as_a_release():
    """build.py refuses to package without litearm_tool_trajectory (PR #317)."""
    for text in (_workflow_text(), _preview_text()):
        for module in (
            "./sdk/litearm-python",
            "./sdk/litearm-tool-trajectory",
            "./sdk/litegrip-python",
            "./sdk/litearm-auto-zero",
            "./sdk/litearm-hand-eye-calibration",
        ):
            assert module in text, f"workflow does not install {module}"


def test_the_preview_runs_on_dispatch_and_on_packaging_pull_requests():
    """A preview is available on demand and whenever packaging code changes.

    The pull_request path filter keeps unrelated UI-only changes from spending
    two runners, while a workflow_dispatch run lets a maintainer build the
    current branch without touching the PR.
    """
    text = _preview_text()

    assert _trigger_block(text, "workflow_dispatch").strip() is not None
    pull_request = _trigger_block(text, "pull_request")
    types = re.search(
        r"^[ \t]*types:(?P<body>.*?)(?=^[ \t]*[a-z_]+:|\Z)",
        pull_request, re.MULTILINE | re.DOTALL)
    assert types is not None, "the pull_request trigger has no types list"
    for kind in ("opened", "synchronize", "reopened"):
        assert re.search(rf"\b{kind}\b", types.group(0)), (
            f"the pull_request trigger does not include {kind!r}")
    for path in (
        ".github/workflows/release.yml",
        ".github/workflows/package-preview.yml",
        "packaging/**",
        "scripts/build-deb.sh",
    ):
        assert path in pull_request, (
            f"the pull_request path filter does not include {path!r}")
