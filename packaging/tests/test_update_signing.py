"""Manifest signing: the signer and the daemon's standard-library verifier agree.

The private key used here is generated inside the test and never written to the
repository. `cryptography` is a test/signing dependency only; the daemon verifier
is plain Python.
"""
from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import stat

import pytest

from litearm_studio_daemon import updates

ROOT = pathlib.Path(__file__).resolve().parents[2]
SIGN_PY = ROOT / "packaging" / "sign_update_manifest.py"


def _load_sign_module():
    spec = importlib.util.spec_from_file_location("litearm_update_signer", SIGN_PY)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sign = _load_sign_module()


def _manifest() -> dict:
    return {
        "schema": 1,
        "platform": "linux-amd64",
        "kind": "exe",
        "channel": "stable",
        "version": "0.27.0",
        "tag": "v0.27.0",
        "notesUrl": "https://example.test/notes",
        "minimumVersion": None,
        "asset": {
            "name": "litearm-studio-0.27.0-linux-amd64",
            "url": "https://example.test/litearm-studio-0.27.0-linux-amd64",
            "sha256": "a" * 64,
            "size": 21897752,
        },
    }


def test_the_two_canonicalisations_are_byte_identical():
    doc = _manifest()
    assert sign.canonical_manifest_bytes(doc) == updates.canonical_manifest_bytes(doc)
    signed = {**doc, "signature": {"ignored": True}}
    assert sign.canonical_manifest_bytes(signed) == updates.canonical_manifest_bytes(doc)


def test_a_signed_manifest_verifies_with_the_standard_library():
    private_key = sign.generate_private_key(2048)
    public_doc = sign.public_key_document(private_key, "test-key")
    public_key = updates.parse_update_public_key(public_doc)
    signed = sign.sign_document(_manifest(), private_key, "test-key")

    updates.verify_manifest_signature(signed, public_key)

    raw = json.dumps(signed).encode("utf-8")
    parsed = updates.parse_manifest(raw, platform="linux-amd64", kind="exe",
                                    public_key=public_key)
    assert str(parsed.version) == "0.27.0"


def test_tampering_after_signing_is_refused():
    private_key = sign.generate_private_key(2048)
    public_key = updates.parse_update_public_key(
        sign.public_key_document(private_key, "test-key"))
    signed = sign.sign_document(_manifest(), private_key, "test-key")
    signed["version"] = "9.9.9"

    with pytest.raises(updates.UpdateError) as excinfo:
        updates.verify_manifest_signature(signed, public_key)
    assert excinfo.value.reason == "bad-signature"


def test_a_build_that_requires_signatures_refuses_an_unsigned_manifest():
    private_key = sign.generate_private_key(2048)
    public_key = updates.parse_update_public_key(
        sign.public_key_document(private_key, "test-key"))
    raw = json.dumps(_manifest()).encode("utf-8")

    with pytest.raises(updates.UpdateError) as excinfo:
        updates.parse_manifest(raw, platform="linux-amd64", kind="exe",
                               public_key=public_key)
    assert excinfo.value.reason == "signature-missing"


def test_a_signature_from_another_key_is_refused():
    signing_key = sign.generate_private_key(2048)
    other_key = sign.generate_private_key(2048)
    public_key = updates.parse_update_public_key(
        sign.public_key_document(other_key, "test-key"))
    signed = sign.sign_document(_manifest(), signing_key, "test-key")

    with pytest.raises(updates.UpdateError) as excinfo:
        updates.verify_manifest_signature(signed, public_key)
    assert excinfo.value.reason == "bad-signature"


def test_signing_a_file_round_trips_through_json(tmp_path):
    private_key = sign.generate_private_key(2048)
    path = tmp_path / "latest-linux-amd64.json"
    path.write_text(json.dumps(_manifest()), encoding="utf-8")

    signed = sign.sign_manifest_file(path, private_key, "test-key")

    on_disk = json.loads(path.read_text(encoding="utf-8"))
    assert on_disk == json.loads(json.dumps(signed))
    assert on_disk["signature"]["algorithm"] == "rsa-sha256"
    assert on_disk["signature"]["keyId"] == "test-key"


def test_the_public_key_document_is_what_the_builder_expects():
    private_key = sign.generate_private_key(2048)
    doc = sign.public_key_document(private_key, "test-key")
    assert set(doc) == {"keyId", "n", "e"}
    assert doc["e"] == 65537
    parsed = updates.parse_update_public_key(json.dumps(doc))
    assert parsed is not None and parsed.key_id == "test-key"


def test_regenerating_a_key_tightens_an_existing_file_mode(tmp_path):
    key_path = tmp_path / "update-signing-key.pem"
    key_path.write_bytes(b"old key")
    os.chmod(key_path, 0o644)

    sign.write_private_key(key_path, sign.generate_private_key(2048))

    # `os.open(..., 0o600)` 只在新建时生效; 覆盖已有文件后必须显式收紧。
    if os.name == "posix":
        assert stat.S_IMODE(key_path.stat().st_mode) == 0o600


def test_verify_accepts_a_matching_signed_manifest(tmp_path):
    private_key = sign.generate_private_key(2048)
    public_doc = sign.public_key_document(private_key, "test-key")
    path = tmp_path / "latest-linux-amd64.json"
    path.write_text(json.dumps(_manifest()), encoding="utf-8")

    sign.sign_manifest_file(path, private_key, "test-key")
    sign.verify_signed_manifests([path], key_id="test-key",
                                 public_key_doc=public_doc)


def test_verify_refuses_a_key_id_that_does_not_match_the_embedded_key(tmp_path):
    private_key = sign.generate_private_key(2048)
    public_doc = sign.public_key_document(private_key, "embedded-key")
    path = tmp_path / "latest-linux-amd64.json"
    path.write_text(json.dumps(_manifest()), encoding="utf-8")
    sign.sign_manifest_file(path, private_key, "signing-key")

    # 签名本身有效, 但 keyId 与客户端内置公钥不一致 —— 客户端会全部拒绝。
    with pytest.raises(SystemExit):
        sign.verify_signed_manifests([path], key_id="signing-key",
                                     public_key_doc=public_doc)


def test_verify_refuses_a_tampered_manifest(tmp_path):
    private_key = sign.generate_private_key(2048)
    public_doc = sign.public_key_document(private_key, "test-key")
    path = tmp_path / "latest-linux-amd64.json"
    path.write_text(json.dumps(_manifest()), encoding="utf-8")
    sign.sign_manifest_file(path, private_key, "test-key")

    signed = json.loads(path.read_text(encoding="utf-8"))
    signed["version"] = "9.9.9"
    path.write_text(json.dumps(signed), encoding="utf-8")

    with pytest.raises(SystemExit):
        sign.verify_signed_manifests([path], key_id="test-key",
                                     public_key_doc=public_doc)
