# RepoVault on-disk format, version 1

This is the byte-level contract between the web app, the offline Python decryptor and any future
implementation. Reference code is in `packages/core/src`. Committed test vectors are in
`packages/core/test/vectors/v1.json` and were independently decoded with Python `cryptography` +
`argon2-cffi` (see §7).

> **Frozen after Phase 2.** Changing anything here needs explicit approval and a version bump.

All integers are unsigned big-endian. "base64" is standard RFC 4648 with padding. "hex" is lower
case. Strings are UTF-8.

## 1. Repositories

| Repo                  | Contents                                                                              |
| --------------------- | ------------------------------------------------------------------------------------- |
| `repovault-index`     | `vault.json` (plaintext), `manifest/**` (encrypted), `README.md`                      |
| `repovault-data-NNNN` | `c/<2 hex>/<32 hex>` chunk objects, `t/<2 hex>/<32 hex>` thumbnail packs, `README.md` |

Object paths are random: 16 random bytes in hex, with the first two hex chars repeated as the
directory. They carry no meaning. Commit messages are generic (`rv: add N objects`).

The repo prefix `repovault` is configurable at setup.

## 2. Primitives and labels

| Use            | Primitive                                                              |
| -------------- | ---------------------------------------------------------------------- |
| Symmetric AEAD | AES-256-GCM, 12-byte random nonce, 16-byte tag                         |
| Key derivation | HKDF-SHA256, 32-byte output                                            |
| Passphrase KDF | Argon2id (v1.3), 32-byte output                                        |
| Content hash   | SHA-256 (dedupe only; stored inside the encrypted manifest)            |
| Compression    | gzip (RFC 1952); zstd (RFC 8878, level 6) for compressible file chunks |

HKDF `info` labels (ASCII):

| Key           | IKM          | salt                  | info             |
| ------------- | ------------ | --------------------- | ---------------- |
| `KEK_rec`     | recovery key | empty                 | `rv/recovery/v1` |
| `K_check`     | DEK          | empty                 | `rv/check/v1`    |
| `K_manifest`  | DEK          | empty                 | `rv/manifest/v1` |
| `K_file(id)`  | DEK          | fileId (16 raw bytes) | `rv/file/v1`     |
| `K_thumb(id)` | DEK          | fileId (16 raw bytes) | `rv/thumb/v1`    |

An empty salt means RFC 5869's default (32 zero bytes). That is equivalent, and it's what
`HKDF(salt=None)` uses in Python.

**Passphrases** are Unicode-normalized to **NFC**, then UTF-8 encoded, before Argon2id. This way
the same passphrase typed on macOS (NFD input) and elsewhere unlocks the same vault.

## 3. `vault.json`

```json
{
  "format": "repovault",
  "version": 1,
  "createdAt": "2026-12-06T00:00:00.000Z",
  "kdf": { "alg": "argon2id", "m": 65536, "t": 3, "p": 1, "salt": "<base64, 16 bytes>" },
  "wrappedKeys": [
    {
      "id": "passphrase",
      "alg": "A256GCM",
      "nonce": "<base64, 12 bytes>",
      "ct": "<base64, 48 bytes>"
    },
    { "id": "recovery", "alg": "A256GCM", "nonce": "<base64>", "ct": "<base64>" }
  ],
  "keyCheck": "<base64: nonce(12) || ciphertext(22) || tag(16)>"
}
```

- `kdf.m` is in KiB. Readers **must reject** `m < 65536`, `t < 3`, `p < 1`, a salt under 16 bytes
  (weak vaults), and `m > 1048576`, `t > 64`, `p > 4` (a hostile `vault.json` used for a memory or
  CPU DoS). Writers calibrate `t` per device and keep `m = 65536`.
- **DEK**: 32 random bytes. Never stored raw.
- **KEK_pass** = Argon2id(NFC(passphrase), salt, m, t, p) as an AES-256 key.
- **Recovery key**: 32 random bytes, shown as RFC 4648 base32 without padding (52 chars) in 13
  dash-separated groups of 4. Readers ignore case, spaces and dashes, and map `0→O`, `1→I`, `8→B`.
- **Wrap**: `ct = AES-GCM(KEK, nonce, DEK, AAD = "rv/wrap/v1:" || id)`, with `id` being
  `passphrase` or `recovery`. The AAD binds each wrapped key to its slot.
- **keyCheck** = `nonce || AES-GCM(K_check, nonce, "RepoVault key check v1", AAD = "rv/check/v1")`.
  If unwrapping fails, the secret was wrong. If unwrapping succeeds but keyCheck fails,
  `vault.json` was tampered with. Implementations report these differently.
- Changing the passphrase replaces the `passphrase` entry and `kdf`. Regenerating the recovery key
  replaces the `recovery` entry. No data is re-encrypted.

## 4. RVC1 object

Used for every file chunk and every manifest object.

```
offset  size  field
0       4     magic "RVC1" (0x52 0x56 0x43 0x31)
4       1     version = 1
5       1     flags: bit0 = compressed, bit1 = final chunk; bits 2–7 must be 0
6       2     reserved = 0
8       4     chunk index (u32)
12      4     total chunks (u32), ≥ 1
16      4     plaintext length of this chunk before compression (u32)
20      12    nonce
32      n+16  AES-256-GCM ciphertext || tag
AAD = bytes[0..32) || context
```

| Object          | Key          | context                                   |
| --------------- | ------------ | ----------------------------------------- |
| File chunk      | `K_file(id)` | fileId, 16 raw bytes                      |
| Manifest object | `K_manifest` | UTF-8 repo path, e.g. `manifest/root.enc` |

A reader **must**, after authenticating:

1. check that `index` and `total` equal the values expected from the manifest (stops reordering
   and truncation);
2. check that `final == (index == total − 1)`;
3. if not compressed, check that the payload length equals `plaintext length`. If compressed,
   decompress with a hard limit of `plaintext length` and require an exact match (stops
   decompression bombs).

Unknown versions are "unsupported". Bad magic or non-zero reserved bits are "malformed".

**File chunks.** A file of `size` bytes and chunk size `cs` has `max(1, ceil(size / cs))` chunks.
An empty file has one empty final chunk. `cs` defaults to 8 MiB (allowed 4–16 MiB) and is stored
per file. Chunk _i_ holds plaintext `[i·cs, min(size, (i+1)·cs))`. Each chunk is compressed on its
own, with the file's `transform.compression` algorithm. A chunk is stored compressed only if that
saves ≥ 5%. The `compressed` flag records the per-chunk choice.

**`sha256`** in a `FileEntry` is the SHA-256 of the file **as selected for upload** (used for
dedupe). When `transform.lossy` is set (Space Saver), the stored bytes are a re-encoding
(`lossy.to`), so their hash differs and readers must not verify it. `name`, `mime` and `size`
describe the stored file.

**Manifest objects.** Always one chunk (`index 0, total 1`). The payload is canonical JSON (§6),
gzip-compressed when that saves ≥ 5%.

## 5. Thumbnail pack

Concatenation of records: `record = nonce(12) || AES-GCM(K_thumb(fileId), nonce, image, AAD)`
with `AAD = fileId (16 raw bytes) || "thumb" | "preview"`. There is no header: the manifest's
`thumb` / `preview` gives `{ shard, pack, packSha, offset, length }`, where `length` covers the
whole record. Images are WebP (JPEG fallback). Thumbnails are ≤ 400 px on the longest side;
previews are ≤ 1600 px.

## 6. Manifest

```
manifest/root.enc            Root
manifest/files/YYYY-MM.enc   Partition: { "version": 1, "files": { [fileId]: FileEntry } }
```

The TypeScript types in `packages/core/src/manifest.ts` (`Root`, `FileEntry`, `ChunkRef`,
`PackRef`) are normative. Partitions are keyed by **upload** month (UTC). Timestamps are
`Date#toISOString()` strings (`YYYY-MM-DDTHH:mm:ss.sssZ`), which sort lexicographically. Canonical
JSON = object keys sorted by code unit, `undefined` omitted, no whitespace.

**Merge** (for concurrent writers; a join, so commutative, associative and idempotent):

| Item              | Rule                                                                                                            |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `FileEntry` by id | a purged entry beats a live one; then greater `purgedAt`; then greater `updatedAt`; then greater canonical JSON |
| Album by id       | greater `updatedAt`, then canonical JSON                                                                        |
| Shard by id       | `bytesUsed` = max, `sealed` = OR, `createdAt` = min, `repo` = max                                               |
| Partition ref     | greater `(count, bytes, canonical JSON)`. Diverged partitions are content-merged and re-uploaded by the writer  |
| Root scalars      | `rev` = max, `updatedAt` = max, `settings` from the root with greater `(updatedAt, canonical settings)`         |

## 7. Test vectors

`packages/core/test/vectors/v1.json` contains a `vault.json` with its passphrase and recovery
key, a three-chunk file, a sealed `root.enc` and a two-record thumbnail pack. All randomness comes
from a seeded generator, so `pnpm vectors` reproduces it byte for byte. CI fails if the code's
output diverges from the committed file.

Known-answer check: Argon2id(`"password"`, salt `"somesaltsomesalt"`, m=65536, t=3, p=1, 32 bytes)
= `7664ad4ba1a3c999fcdd0991ffc2270f78302d2383233db5e7befc85d1bb1819`. hash-wasm and libargon2
(argon2-cffi) agree.

## 8. Known metadata leakage

GitHub (and anyone with repo access) can see object sizes (≈ plaintext or compressed size + 48
bytes per chunk), object counts, which objects are uploaded together, commit times, and the number
and approximate size of manifest partitions (which reveals upload-month activity). Names, types,
dates, dimensions and content are not visible.
