"""Write the update manifest a released build advertises.

Usage (**repository root**, after `packaging/build.py` has produced the artifact):

```bash
# Per-platform manifest (schema 1), one file per platform.
python packaging/update_manifest.py \
    --version v0.27.0 \
    --platform windows-amd64 \
    --kind exe \
    --asset upload/litearm-studio-0.27.0-windows-amd64.exe \
    --out upload/latest-windows-amd64.json

# One manifest for the whole release (schema 2), merged from the per-platform files.
python packaging/update_manifest.py \
    --merge upload/latest-*.json \
    --out upload/latest.json
```

The manifest is the only thing the updater reads. It carries the version, the
asset URL, its SHA-256 and its size; the client downloads the asset and verifies
both before doing anything with it. The release publishes one combined manifest,
`latest.json`, whose `platforms` map holds one entry per platform. The
per-platform files stay published during the transition so clients that predate
the combined manifest keep updating.

The hash is computed from the file that is about to be uploaded, not from a
build log, so a manifest cannot describe bytes that were never shipped. The
default asset URL is the GitHub release download URL for the same tag; pass
`--asset-url` when the bytes are served from a mirror.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import re
import sys
import urllib.parse
from typing import Any, Dict, Optional, Sequence, Tuple

# Windows consoles default to cp1252 and would raise on any non-ASCII print. Same
# guard as build.py / deb.py / checksums.py: a release script must not die on its
# last line after the work is already done.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
    except Exception:  # noqa: BLE001 - non-standard stream or old interpreter
        pass

DEFAULT_REPO = "nexform-tech/litearm-studio"
DEFAULT_CHANNEL = "stable"
COMBINED_SCHEMA = 2

#: Fields every per-platform manifest in a merge must agree on: one release, one tag.
_SHARED_FIELDS = ("schema", "version", "tag", "channel", "notesUrl", "minimumVersion")

_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
_PLATFORM_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
_ASSET_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]*$")
_KINDS = ("exe", "deb")


def normalize_version(value: str) -> str:
    """`v0.27.0` / `0.27.0` → `0.27.0`; anything else is a release-script bug."""
    version = value.strip()
    if version.startswith("v"):
        version = version[1:]
    if not _VERSION_RE.fullmatch(version):
        raise SystemExit(f"[manifest] version must be X.Y.Z: {value!r}")
    return version


def _version_tuple(value: str) -> Tuple[int, int, int]:
    """A validated `X.Y.Z` string as a comparable tuple."""
    major, minor, patch = (int(part) for part in value.split("."))
    return major, minor, patch


def sha256_of(path: pathlib.Path) -> str:
    """Hash the file in chunks — release artifacts are about 22 MB, not gigabytes."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _valid_https_url(value: str) -> bool:
    """The daemon accepts HTTPS only (loopback HTTP is a local-test escape hatch)."""
    try:
        parts = urllib.parse.urlsplit(value)
    except ValueError:
        return False
    return parts.scheme == "https" and bool(parts.netloc)


def build_manifest(*, version: str, platform: str, kind: str, asset: pathlib.Path,
                   repo: str = DEFAULT_REPO, channel: str = DEFAULT_CHANNEL,
                   tag: Optional[str] = None, asset_url: Optional[str] = None,
                   notes_url: Optional[str] = None,
                   minimum: Optional[str] = None) -> Dict[str, Any]:
    """Build the manifest document for one artifact.

    The function is pure apart from reading `asset`; tests use it without touching
    the release workflow.
    """
    version = normalize_version(version)
    if not _PLATFORM_RE.fullmatch(platform):
        raise SystemExit(f"[manifest] platform has unexpected characters: {platform!r}")
    if kind not in _KINDS:
        raise SystemExit(f"[manifest] kind must be one of {_KINDS}: {kind!r}")
    # The platform key and the install kind must agree. A deb manifest with an
    # `exe` platform key would be fetched by portable clients and vice versa.
    if (kind == "deb") != platform.endswith("-deb"):
        raise SystemExit(
            f"[manifest] platform {platform!r} and kind {kind!r} do not match")
    if not asset.is_file():
        raise SystemExit(f"[manifest] asset does not exist: {asset}")
    name = asset.name
    if not _ASSET_NAME_RE.fullmatch(name):
        raise SystemExit(f"[manifest] asset name has unexpected characters: {name!r}")

    tag = (tag or f"v{version}").strip()
    asset_url = (asset_url or
                 f"https://github.com/{repo}/releases/download/{tag}/{name}")
    notes_url = (notes_url or
                 f"https://github.com/{repo}/releases/tag/{tag}")
    # 客户端 (`updates._valid_url`) 只接受 HTTPS，并要求 URL 最后一段与
    # `asset.name` 相同。这里提前用同一条判据，免得发布一份所有客户端都拒绝的
    # 清单 —— 尤其是手写 `--asset-url` 的镜像构建。
    if not _valid_https_url(asset_url):
        raise SystemExit(f"[manifest] asset url must be https: {asset_url!r}")
    if urllib.parse.urlsplit(asset_url).path.rsplit("/", 1)[-1] != name:
        raise SystemExit(
            f"[manifest] asset url must end in the asset name {name!r}: {asset_url!r}")
    if not _valid_https_url(notes_url):
        raise SystemExit(f"[manifest] notes url must be https: {notes_url!r}")
    minimum = normalize_version(minimum) if minimum else None
    # 最低版本高于本次发布 = 客户端装完这个版本仍然低于最低版本, 而清单又已经是
    # 最新的: 强制更新会把运动永久锁死, 且没有可装的更新。这种配置错误必须在
    # 生成清单时失败, 而不是等到客户机器上才发现。
    if minimum is not None and _version_tuple(minimum) > _version_tuple(version):
        raise SystemExit(
            f"[manifest] minimumVersion {minimum!r} is higher than the release "
            f"version {version!r}; installed clients could never satisfy it")

    return {
        "schema": 1,
        "platform": platform,
        "kind": kind,
        "channel": channel,
        "version": version,
        "tag": tag,
        "notesUrl": notes_url,
        "minimumVersion": minimum,
        "asset": {
            "name": name,
            "url": asset_url,
            "sha256": sha256_of(asset),
            "size": asset.stat().st_size,
        },
    }


def build_combined_manifest(docs: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """Merge per-platform (schema 1) manifests into one schema 2 manifest.

    Every platform in a release comes from the same tag, so the shared fields must
    agree; a mismatch means the files describe different releases.
    """
    if not docs:
        raise SystemExit("[manifest] --merge needs at least one manifest")
    first = docs[0]
    if not isinstance(first, dict) or first.get("schema") != 1:
        raise SystemExit("[manifest] --merge takes schema 1 manifests")
    for field in _SHARED_FIELDS:
        if field not in first:
            raise SystemExit(f"[manifest] merged manifest is missing {field!r}")
    platforms: Dict[str, Any] = {}
    for doc in docs:
        if not isinstance(doc, dict) or doc.get("schema") != 1:
            raise SystemExit("[manifest] --merge takes schema 1 manifests")
        for field in _SHARED_FIELDS:
            if doc.get(field) != first.get(field):
                raise SystemExit(
                    f"[manifest] merged manifests disagree on {field!r}: "
                    f"{doc.get(field)!r} != {first.get(field)!r}")
        platform = doc.get("platform")
        if not isinstance(platform, str) or not _PLATFORM_RE.fullmatch(platform):
            raise SystemExit(f"[manifest] manifest has an invalid platform: {platform!r}")
        if platform in platforms:
            raise SystemExit(f"[manifest] platform {platform!r} appears twice")
        if doc.get("kind") not in _KINDS:
            raise SystemExit(
                f"[manifest] manifest for {platform!r} has invalid kind {doc.get('kind')!r}")
        if not isinstance(doc.get("asset"), dict):
            raise SystemExit(f"[manifest] manifest for {platform!r} has no asset object")
        platforms[platform] = {"kind": doc["kind"], "asset": doc["asset"]}
    return {
        "schema": COMBINED_SCHEMA,
        "channel": first["channel"],
        "version": first["version"],
        "tag": first["tag"],
        "notesUrl": first["notesUrl"],
        "minimumVersion": first["minimumVersion"],
        "platforms": platforms,
    }


def _write(path: pathlib.Path, document: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document, ensure_ascii=False, indent=2,
                               sort_keys=True) + "\n", encoding="utf-8")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="packaging/update_manifest.py",
        description="Write the update manifest a released build advertises.")
    parser.add_argument("--version",
                        help="release version; a leading `v` is stripped")
    parser.add_argument("--platform",
                        help="platform key, e.g. windows-amd64 or linux-amd64-deb")
    parser.add_argument("--kind", choices=_KINDS,
                        help="install kind the manifest is for")
    parser.add_argument("--asset", type=pathlib.Path,
                        help="artifact to hash and describe")
    parser.add_argument("--merge", type=pathlib.Path, nargs="+", metavar="MANIFEST",
                        help="merge schema 1 per-platform manifests into one schema 2 manifest")
    parser.add_argument("--out", required=True, type=pathlib.Path,
                        help="manifest path to write")
    parser.add_argument("--repo", default=DEFAULT_REPO,
                        help=f"GitHub owner/repo for the default URLs (default: {DEFAULT_REPO})")
    parser.add_argument("--tag", default=None,
                        help="release tag for the URLs (default: v<version>)")
    parser.add_argument("--channel", default=DEFAULT_CHANNEL,
                        help=f"update channel (default: {DEFAULT_CHANNEL})")
    parser.add_argument("--asset-url", default=None,
                        help="override the artifact URL (for a mirror)")
    parser.add_argument("--notes-url", default=None,
                        help="override the release-notes URL")
    parser.add_argument("--minimum", default=None,
                        help="versions below this are marked required")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    if args.merge:
        for name in ("version", "platform", "kind", "asset"):
            if getattr(args, name) is not None:
                raise SystemExit(f"[manifest] --merge cannot be combined with --{name}")
        docs = []
        for path in args.merge:
            try:
                docs.append(json.loads(path.read_text(encoding="utf-8")))
            except (OSError, ValueError) as exc:
                raise SystemExit(f"[manifest] cannot read {path}: {exc}") from exc
        document = build_combined_manifest(docs)
        _write(args.out, document)
        print(f"[manifest] {args.out}: {document['version']} "
              f"{len(document['platforms'])} platforms")
        return 0
    missing = [name for name in ("version", "platform", "kind", "asset")
               if getattr(args, name) is None]
    if missing:
        raise SystemExit(
            "[manifest] missing required arguments: "
            + ", ".join(f"--{name}" for name in missing))
    document = build_manifest(
        version=args.version,
        platform=args.platform,
        kind=args.kind,
        asset=args.asset,
        repo=args.repo,
        channel=args.channel,
        tag=args.tag,
        asset_url=args.asset_url,
        notes_url=args.notes_url,
        minimum=args.minimum,
    )
    _write(args.out, document)
    print(f"[manifest] {args.out}: {document['version']} "
          f"{document['platform']} {document['asset']['sha256']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
