"""Generate the update signing key and sign release manifests.

The daemon verifies manifests with a small, standard-library RSA/SHA-256 check
(see `updates.verify_manifest_signature`), so this tool is the **only** place
that needs `cryptography`. It never ships inside the application bundle.

Typical release flow:

```bash
# Once, in a secure environment:
python packaging/sign_update_manifest.py \
    --generate-key update-signing-key.pem --key-id litearm-2026

# Store the private key as the GitHub secret LITEARM_STUDIO_UPDATE_SIGNING_KEY,
# and the printed public-key JSON as the repository variable
# LITEARM_STUDIO_UPDATE_PUBKEY.
python packaging/sign_update_manifest.py \
    --print-public-key --key update-signing-key.pem --key-id litearm-2026

# Each release, after packaging/update_manifest.py has written the manifests:
python packaging/sign_update_manifest.py \
    --sign upload/latest-*.json \
    --key update-signing-key.pem --key-id litearm-2026
```

Canonicalisation is defined once here and once in the daemon; the test suite
signs with this module and verifies with the daemon's implementation, so a
drift between the two shows up as a failing test instead of an update that no
client accepts.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import pathlib
import sys
from typing import Any, Dict, Iterable, Optional

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
    except Exception:  # noqa: BLE001 - non-standard stream or old interpreter
        pass

SIGNATURE_SCHEMA = 1
SIGNATURE_ALGORITHM = "rsa-sha256"
DEFAULT_KEY_SIZE = 3072


def _cryptography():
    try:
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import padding, rsa
    except ImportError as exc:  # pragma: no cover - release job installs it
        raise SystemExit(
            "签名工具需要 cryptography: pip install cryptography "
            "(daemon 的 test extra 已包含它)") from exc
    return hashes, serialization, padding, rsa


def canonical_manifest_bytes(doc: Dict[str, Any]) -> bytes:
    """Must stay byte-identical to `updates.canonical_manifest_bytes`."""
    payload = {k: v for k, v in doc.items() if k != "signature"}
    return json.dumps(payload, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def generate_private_key(key_size: int = DEFAULT_KEY_SIZE):
    _, _, _, rsa = _cryptography()
    return rsa.generate_private_key(public_exponent=65537, key_size=key_size)


def write_private_key(path: pathlib.Path, private_key) -> None:
    _, serialization, _, _ = _cryptography()
    data = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)


def load_private_key(path: pathlib.Path):
    _, serialization, _, _ = _cryptography()
    try:
        return serialization.load_pem_private_key(path.read_bytes(), password=None)
    except (OSError, ValueError) as exc:
        raise SystemExit(f"读不到签名私钥 {path}: {exc}") from exc


def public_key_document(private_key, key_id: str) -> Dict[str, Any]:
    numbers = private_key.public_key().public_numbers()
    width = (numbers.n.bit_length() + 7) // 8
    return {
        "keyId": key_id,
        "n": base64.b64encode(numbers.n.to_bytes(width, "big")).decode("ascii"),
        "e": int(numbers.e),
    }


def sign_document(doc: Dict[str, Any], private_key, key_id: str) -> Dict[str, Any]:
    hashes, _, padding, _ = _cryptography()
    signature = private_key.sign(
        canonical_manifest_bytes(doc), padding.PKCS1v15(), hashes.SHA256())
    signed = dict(doc)
    signed["signature"] = {
        "schema": SIGNATURE_SCHEMA,
        "algorithm": SIGNATURE_ALGORITHM,
        "keyId": key_id,
        "value": base64.b64encode(signature).decode("ascii"),
    }
    return signed


def sign_manifest_file(path: pathlib.Path, private_key, key_id: str) -> Dict[str, Any]:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SystemExit(f"读不到清单 {path}: {exc}") from exc
    if not isinstance(doc, dict):
        raise SystemExit(f"清单 {path} 的顶层不是 JSON 对象")
    signed = sign_document(doc, private_key, key_id)
    path.write_text(json.dumps(signed, ensure_ascii=False, indent=2,
                               sort_keys=True) + "\n", encoding="utf-8")
    return signed


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="packaging/sign_update_manifest.py",
        description="Generate an RSA key or sign release update manifests.")
    parser.add_argument("--generate-key", type=pathlib.Path, metavar="PATH",
                        help="generate a private key and write it to PATH")
    parser.add_argument("--key-size", type=int, default=DEFAULT_KEY_SIZE,
                        help=f"RSA key size for --generate-key (default {DEFAULT_KEY_SIZE})")
    parser.add_argument("--key", type=pathlib.Path, metavar="PATH",
                        help="private key PEM")
    parser.add_argument("--key-id", metavar="ID",
                        help="short key identifier embedded in manifests")
    parser.add_argument("--sign", type=pathlib.Path, nargs="+", metavar="MANIFEST",
                        help="sign one or more manifest files in place")
    parser.add_argument("--print-public-key", action="store_true",
                        help="print the public-key JSON for the build variable")
    return parser


def main(argv: Optional[Iterable[str]] = None) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    if args.generate_key:
        if not args.key_id:
            raise SystemExit("--generate-key 需要 --key-id")
        private_key = generate_private_key(args.key_size)
        write_private_key(args.generate_key, private_key)
        print(f"[sign] 私钥已写入 {args.generate_key} (仅当前用户可读)")
        print(json.dumps(public_key_document(private_key, args.key_id),
                         ensure_ascii=False, sort_keys=True, separators=(",", ":")))
        print("[sign] 把上面的 JSON 存成仓库变量 LITEARM_STUDIO_UPDATE_PUBKEY; "
              "私钥内容存成 secret LITEARM_STUDIO_UPDATE_SIGNING_KEY")
        return 0

    if not args.key or not args.key_id:
        if args.print_public_key or args.sign:
            raise SystemExit("--sign / --print-public-key 需要 --key 与 --key-id")
        build_parser().print_help()
        return 2
    private_key = load_private_key(args.key)
    if args.print_public_key and not args.sign:
        print(json.dumps(public_key_document(private_key, args.key_id),
                         ensure_ascii=False, sort_keys=True, separators=(",", ":")))
    if args.sign:
        for path in args.sign:
            signed = sign_manifest_file(path, private_key, args.key_id)
            print(f"[sign] {path}: {signed['version']} {signed['platform']} "
                  f"key={args.key_id}")
    if not args.print_public_key and not args.sign:
        build_parser().print_help()
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
