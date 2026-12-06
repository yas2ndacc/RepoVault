"""Format v1 primitives (docs/FORMAT.md). Mirrors packages/core/src; no dependency on the app."""

from __future__ import annotations

import base64
import gzip
import json
import struct
import unicodedata
import zlib
from dataclasses import dataclass

from argon2.low_level import Type, hash_secret_raw
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

RVC1_MAGIC = b"RVC1"
HEADER_LEN = 32
NONCE_LEN = 12
KEY_CHECK_PLAINTEXT = b"RepoVault key check v1"

# Argon2id bounds (FORMAT §3): reject weak vaults and hostile parameters.
KDF_MIN = {"m": 65536, "t": 3, "p": 1}
KDF_MAX = {"m": 1048576, "t": 64, "p": 4}


class FormatError(Exception):
    """Malformed or unsupported data."""


class IntegrityError(Exception):
    """Authentication failed or the structure doesn't match the manifest (tampering)."""


class WrongKeyError(Exception):
    """The passphrase or recovery key is not correct."""


def b64(s: str) -> bytes:
    return base64.b64decode(s, validate=True)


def hkdf(ikm: bytes, info: str, salt: bytes | None = None) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=salt or None, info=info.encode()).derive(ikm)


def parse_recovery_key(text: str) -> bytes:
    """FORMAT §3: ignore case, spaces and dashes; map 0→O, 1→I, 8→B; base32 without padding."""
    s = "".join(ch for ch in text.upper() if ch not in " -\t\n")
    s = s.translate(str.maketrans({"0": "O", "1": "I", "8": "B"}))
    if len(s) != 52:
        raise WrongKeyError("a recovery key has 52 characters")
    try:
        raw = base64.b32decode(s + "====")
    except Exception as e:  # noqa: BLE001
        raise WrongKeyError("not a valid recovery key") from e
    if len(raw) != 32:
        raise WrongKeyError("not a valid recovery key")
    return raw


def _check_kdf(kdf: dict) -> None:
    if kdf.get("alg") != "argon2id":
        raise FormatError(f"unsupported kdf {kdf.get('alg')!r}")
    for k in ("m", "t", "p"):
        v = kdf.get(k)
        if not isinstance(v, int) or v < KDF_MIN[k] or v > KDF_MAX[k]:
            raise FormatError(f"kdf.{k}={v!r} is outside the allowed range")
    if len(b64(kdf["salt"])) < 16:
        raise FormatError("kdf salt is too short")


def _kek(vault: dict, slot: str, secret: str) -> bytes:
    if slot == "passphrase":
        kdf = vault["kdf"]
        _check_kdf(kdf)
        pw = unicodedata.normalize("NFC", secret).encode()
        return hash_secret_raw(pw, b64(kdf["salt"]), kdf["t"], kdf["m"], kdf["p"], 32, Type.ID)
    return hkdf(parse_recovery_key(secret), "rv/recovery/v1")


def unlock(vault: dict, *, passphrase: str | None = None, recovery_key: str | None = None) -> bytes:
    """Return the raw 32-byte DEK. WrongKeyError for a wrong secret, IntegrityError for tampering."""
    if vault.get("format") != "repovault":
        raise FormatError("not a RepoVault vault.json")
    if vault.get("version") != 1:
        raise FormatError(f"unsupported vault version {vault.get('version')!r}")
    slot, secret = ("passphrase", passphrase) if passphrase is not None else ("recovery", recovery_key)
    if secret is None:
        raise ValueError("give a passphrase or a recovery key")
    entry = next((w for w in vault["wrappedKeys"] if w["id"] == slot), None)
    if entry is None:
        raise WrongKeyError(f"this vault has no {slot} key")
    kek = _kek(vault, slot, secret)
    try:
        dek = AESGCM(kek).decrypt(b64(entry["nonce"]), b64(entry["ct"]), f"rv/wrap/v1:{slot}".encode())
    except InvalidTag as e:
        raise WrongKeyError(f"the {slot} is not correct") from e
    check = b64(vault["keyCheck"])
    try:
        pt = AESGCM(hkdf(dek, "rv/check/v1")).decrypt(check[:NONCE_LEN], check[NONCE_LEN:], b"rv/check/v1")
    except InvalidTag as e:
        raise IntegrityError("keyCheck failed: vault.json was modified") from e
    if pt != KEY_CHECK_PLAINTEXT:
        raise IntegrityError("keyCheck mismatch")
    return dek


@dataclass(frozen=True)
class Header:
    compressed: bool
    final: bool
    index: int
    total: int
    plain_length: int
    nonce: bytes


def parse_header(obj: bytes) -> Header:
    if len(obj) < HEADER_LEN + 16:
        raise FormatError("object too short")
    if obj[:4] != RVC1_MAGIC:
        raise FormatError("bad magic")
    if obj[4] != 1:
        raise FormatError(f"unsupported RVC1 version {obj[4]}")
    flags = obj[5]
    if flags & 0xFC or obj[6:8] != b"\x00\x00":
        raise FormatError("reserved bits set")
    index, total, plain_length = struct.unpack(">III", obj[8:20])
    if total < 1 or index >= total:
        raise FormatError("bad chunk index/total")
    return Header(bool(flags & 1), bool(flags & 2), index, total, plain_length, obj[20:32])


def _decompress(alg: str, data: bytes, expected: int) -> bytes:
    if alg == "gzip":
        d = zlib.decompressobj(wbits=16 + zlib.MAX_WBITS)
        out = d.decompress(data, expected + 1)
        if not d.eof or d.unconsumed_tail:
            raise IntegrityError("decompressed data exceeds declared length or is truncated")
    elif alg == "zstd":
        try:
            import zstandard
        except ImportError as e:  # pragma: no cover
            raise FormatError("this vault uses zstd: pip install zstandard") from e
        try:
            out = zstandard.ZstdDecompressor().decompress(data, max_output_size=expected + 1)
        except zstandard.ZstdError as e:
            raise IntegrityError("corrupt zstd data") from e
    else:
        raise IntegrityError(f"compressed chunk with compression {alg!r}")
    if len(out) != expected:
        raise IntegrityError("decompressed length mismatch")
    return out


def _open(key: bytes, obj: bytes, context: bytes, *, index: int, total: int, compression: str) -> bytes:
    h = parse_header(obj)
    try:
        payload = AESGCM(key).decrypt(h.nonce, obj[HEADER_LEN:], obj[:HEADER_LEN] + context)
    except InvalidTag as e:
        raise IntegrityError("authentication failed") from e
    if h.index != index or h.total != total:
        raise IntegrityError(f"chunk is #{h.index}/{h.total}, expected #{index}/{total}")
    if h.final != (index == total - 1):
        raise IntegrityError("final flag mismatch")
    if h.compressed:
        return _decompress(compression, payload, h.plain_length)
    if len(payload) != h.plain_length:
        raise IntegrityError("length mismatch")
    return payload


def file_key(dek: bytes, file_id: str) -> bytes:
    return hkdf(dek, "rv/file/v1", bytes.fromhex(file_id))


def thumb_key(dek: bytes, file_id: str) -> bytes:
    return hkdf(dek, "rv/thumb/v1", bytes.fromhex(file_id))


def decrypt_chunk(dek: bytes, file_id: str, obj: bytes, *, index: int, total: int, compression: str) -> bytes:
    return _open(file_key(dek, file_id), obj, bytes.fromhex(file_id), index=index, total=total, compression=compression)


def open_manifest_object(dek: bytes, path: str, obj: bytes) -> dict:
    data = _open(hkdf(dek, "rv/manifest/v1"), obj, path.encode(), index=0, total=1, compression="gzip")
    return json.loads(data.decode())


def open_pack_record(dek: bytes, pack: bytes, file_id: str, kind: str, offset: int, length: int) -> bytes:
    rec = pack[offset : offset + length]
    if len(rec) != length or length < NONCE_LEN + 16:
        raise IntegrityError("pack record out of range")
    try:
        return AESGCM(thumb_key(dek, file_id)).decrypt(rec[:NONCE_LEN], rec[NONCE_LEN:], bytes.fromhex(file_id) + kind.encode())
    except InvalidTag as e:
        raise IntegrityError("thumbnail authentication failed") from e


class Vault:
    """An unlocked vault read from cloned repos on disk."""

    def __init__(self, index_dir, data_dirs, dek: bytes):
        from pathlib import Path

        self.index = Path(index_dir)
        self.data = [Path(d) for d in data_dirs]
        self.dek = dek

    @staticmethod
    def read_vault_json(index_dir) -> dict:
        from pathlib import Path

        return json.loads((Path(index_dir) / "vault.json").read_text("utf-8"))

    def _object(self, shard: str, path: str) -> bytes:
        named = [d for d in self.data if d.name == shard]
        for d in named + [d for d in self.data if d not in named]:
            p = d / path
            if p.is_file():
                return p.read_bytes()
        raise FileNotFoundError(f"{shard}/{path} not found in any --data directory")

    def root(self) -> dict:
        return open_manifest_object(self.dek, "manifest/root.enc", (self.index / "manifest/root.enc").read_bytes())

    def files(self) -> list[dict]:
        out: dict[str, dict] = {}
        for ref in self.root().get("partitions", []):
            part = open_manifest_object(self.dek, ref["path"], (self.index / ref["path"]).read_bytes())
            out.update(part.get("files", {}))
        return [e for e in out.values() if not e.get("purgedAt")]

    def albums(self) -> list[dict]:
        return [a for a in self.root().get("albums", []) if not a.get("deletedAt")]

    def read_file(self, e: dict):
        """Yield the decrypted chunks of a file entry, in order, verifying structure and length."""
        chunks = sorted(e["chunks"], key=lambda c: c["i"])
        total = len(chunks)
        if [c["i"] for c in chunks] != list(range(total)):
            raise IntegrityError(f"{e['name']}: chunk list has gaps")
        size = 0
        for c in chunks:
            obj = self._object(c["shard"], c["path"])
            data = decrypt_chunk(self.dek, e["id"], obj, index=c["i"], total=total, compression=e["transform"]["compression"])
            size += len(data)
            yield data
        if size != e["size"]:
            raise IntegrityError(f"{e['name']}: size {size} != {e['size']}")


def gzip_bytes(data: bytes) -> bytes:  # used by tests
    return gzip.compress(data)
