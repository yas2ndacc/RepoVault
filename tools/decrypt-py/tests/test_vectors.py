"""Decode the committed TS test vectors (packages/core/test/vectors/v1.json) independently."""

import base64
import json
from pathlib import Path

import pytest

from repovault_decrypt import (
    IntegrityError,
    WrongKeyError,
    decrypt_chunk,
    open_manifest_object,
    open_pack_record,
    unlock,
)

V = json.loads((Path(__file__).parents[3] / "packages/core/test/vectors/v1.json").read_text("utf-8"))


@pytest.fixture(scope="module")
def dek():
    return unlock(V["vaultJson"], passphrase=V["passphrase"])


def test_unlock_with_passphrase_and_recovery_key(dek):
    assert len(dek) == 32
    assert unlock(V["vaultJson"], recovery_key=V["recoveryKey"].lower().replace("-", " ")) == dek


def test_wrong_secrets_are_wrong_key():
    with pytest.raises(WrongKeyError):
        unlock(V["vaultJson"], passphrase="nope")
    with pytest.raises(WrongKeyError):
        unlock(V["vaultJson"], recovery_key="A" * 52)


def test_tampered_keycheck_is_integrity_error():
    bad = dict(V["vaultJson"])
    kc = bytearray(base64.b64decode(bad["keyCheck"]))
    kc[-1] ^= 1
    bad["keyCheck"] = base64.b64encode(bytes(kc)).decode()
    with pytest.raises(IntegrityError):
        unlock(bad, passphrase=V["passphrase"])


def test_file_chunks(dek):
    f = V["file"]
    chunks = [bytes.fromhex(h) for h in f["chunksHex"]]
    out = b"".join(
        decrypt_chunk(dek, f["fileId"], c, index=i, total=len(chunks), compression=f["compression"])
        for i, c in enumerate(chunks)
    )
    assert out.decode() == f["plaintextUtf8"]
    with pytest.raises(IntegrityError):  # reorder
        decrypt_chunk(dek, f["fileId"], chunks[1], index=0, total=len(chunks), compression="none")
    with pytest.raises(IntegrityError):  # truncation: drop the final chunk
        decrypt_chunk(dek, f["fileId"], chunks[-2], index=len(chunks) - 2, total=len(chunks) - 1, compression="none")
    flipped = bytearray(chunks[0])
    flipped[40] ^= 1
    with pytest.raises(IntegrityError):
        decrypt_chunk(dek, f["fileId"], bytes(flipped), index=0, total=len(chunks), compression="none")


def test_manifest_root(dek):
    m = V["manifestRoot"]
    root = open_manifest_object(dek, m["path"], base64.b64decode(m["objectB64"]))
    assert root == m["json"]
    with pytest.raises(IntegrityError):  # bound to its path
        open_manifest_object(dek, "manifest/other.enc", base64.b64decode(m["objectB64"]))


def test_thumb_pack(dek):
    t = V["thumbPack"]
    pack = bytes.fromhex(t["packHex"])
    for e in t["entries"]:
        img = open_pack_record(dek, pack, e["fileId"], e["kind"], e["offset"], e["length"])
        assert len(img) == e["length"] - 28
    e = t["entries"][0]
    other = "preview" if e["kind"] == "thumb" else "thumb"
    with pytest.raises(IntegrityError):
        open_pack_record(dek, pack, e["fileId"], other, e["offset"], e["length"])
