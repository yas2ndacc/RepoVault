# RepoVault: a learning guide

This guide explains **everything RepoVault does and why**: the tech stack, the architecture, every
major flow, and, in the most detail, **the algorithms** behind it. It's written to be read top to
bottom by someone who wants to understand (and be able to rebuild) the system.

Companion documents:

| Doc                          | What it's for                                          |
| ---------------------------- | ------------------------------------------------------ |
| [SPEC.md](../SPEC.md)        | The original requirements                              |
| [FORMAT.md](FORMAT.md)       | The byte-level contract (normative, frozen at v1)      |
| [SECURITY.md](SECURITY.md)   | Threat model                                           |
| [DECISIONS.md](DECISIONS.md) | Every design decision with its reasoning (ADR-001…013) |
| [SETUP.md](SETUP.md)         | Manual setup, acceptance tests, production deploy      |

**Contents**

1. [The idea in one page](#1-the-idea-in-one-page)
2. [Tech stack, and why each piece](#2-tech-stack-and-why-each-piece)
3. [Architecture](#3-architecture)
4. [Code map](#4-code-map)
5. [Flows, step by step](#5-flows-step-by-step)
6. [Algorithms in depth](#6-algorithms-in-depth)
7. [Data model reference](#7-data-model-reference)
8. [Security model](#8-security-model)
9. [Testing strategy](#9-testing-strategy)
10. [Build, deploy and operate](#10-build-deploy-and-operate)
11. [How the project was built (phases)](#11-how-the-project-was-built-phases)
12. [Glossary](#12-glossary)
13. [Suggested reading order and exercises](#13-suggested-reading-order-and-exercises)

---

## 1. The idea in one page

**Problem:** you want somewhere free and durable to keep photos and files, but you don't want the
storage provider to be able to read them.

**Idea:** GitHub gives every account free private repositories. RepoVault turns a few of those
repos into an **encrypted object store**:

- Everything is encrypted **in the browser**, before upload, with keys derived from a passphrase
  only you know. This is **zero-knowledge** (end-to-end encryption): GitHub, the RepoVault server
  and anyone who gets into your repos see only random bytes.
- Files are cut into **8 MiB chunks**. Each chunk is (optionally) compressed, encrypted, and
  stored as a git blob under a **random path** such as `c/3f/3fa9…`.
- A small encrypted **manifest** (a database stored as encrypted JSON files) records which chunks
  make up which file, plus names, dates, albums, thumbnails, etc.
- The only server is a tiny **stateless** Cloudflare Worker that does the GitHub sign-in (it has
  to, because sign-in needs a client secret that can't live in a browser). File bytes never pass
  through it.

```
Your files ──► browser: hash, classify, thumbnail, compress, encrypt ──► GitHub (ciphertext only)
                         ▲
              passphrase ┘ (never leaves the device)
```

What GitHub can see: how many objects, their sizes, and when they were committed. What it can't:
names, types, dates, contents, thumbnails, albums.

---

## 2. Tech stack, and why each piece

### Languages and tooling

| Piece                                            | Why                                                                                                                                            |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **TypeScript (strict)**                          | One language for browser, worker and core; strict mode + `exactOptionalPropertyTypes` + `noUncheckedIndexedAccess` catch whole classes of bugs |
| **pnpm workspaces** (monorepo)                   | Several packages share code (`packages/core` is used by the web app _and_ the vector generator) with fast, strict installs                     |
| **Vitest**                                       | Fast unit tests, same config style as Vite; projects per package; coverage gate (95% on core)                                                  |
| **fast-check**                                   | Property-based testing for the manifest merge laws                                                                                             |
| **ESLint (typescript-eslint strict) + Prettier** | Consistent, safe code                                                                                                                          |
| **Python 3** (`tools/decrypt-py`)                | An _independent_ implementation of the format proves it is documented well enough to never lock you in                                         |

### Browser app (`apps/web`)

| Piece                           | Why                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **React 19 + Vite**             | Mature UI library; Vite gives fast dev and good code-splitting for lazy WASM codecs                                             |
| **Tailwind CSS**                | Styling without a component framework; dark mode for free                                                                       |
| **Zustand**                     | Tiny global store for the app state machine (signed-out → setup → locked → unlocked)                                            |
| **react-router**                | `/` (landing) and `/app`                                                                                                        |
| **@tanstack/react-virtual**     | Virtualized gallery: only visible rows exist in the DOM, so 50k files scroll smoothly                                           |
| **WebCrypto** (`crypto.subtle`) | Browser-native, audited AES-GCM, HKDF, SHA-256; keys can be **non-extractable**                                                 |
| **hash-wasm**                   | Argon2id (not in WebCrypto) and _incremental_ SHA-256 for multi-GB files                                                        |
| **Web Workers + Comlink**       | Hashing, thumbnailing, compression and encryption run off the main thread; Comlink makes worker calls look like async functions |
| **idb** (IndexedDB)             | Local cache of _encrypted_ objects and upload job records                                                                       |
| **exifr** (lite)                | Reads the photo's capture date and orientation from EXIF                                                                        |
| **libheif-js** (WASM, lazy)     | Decodes iPhone HEIC photos in Chrome/Firefox for thumbnails                                                                     |
| **@bokuweb/zstd-wasm** (lazy)   | zstd compression for text-like files                                                                                            |
| **@jsquash/avif** (lazy)        | AVIF encoder for the optional "Space Saver"                                                                                     |
| **client-zip**                  | Streams a zip of decrypted files for export                                                                                     |
| **zxcvbn-ts** (lazy)            | Realistic passphrase-strength estimate                                                                                          |
| **vite-plugin-pwa / Workbox**   | Service Worker: offline app shell, installable PWA, and the video-streaming route                                               |
| **lucide-react**                | Icons                                                                                                                           |

### GitHub client (`packages/github`)

| Piece                                          | Why                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------ |
| **@octokit/core** + throttling + retry plugins | Typed REST calls with automatic `retry-after` handling for GitHub rate limits  |
| **Git Data API** (blobs, trees, commits, refs) | Lets one commit add hundreds of files, which the simpler Contents API can't do |

### Server (`apps/worker`)

| Piece                                  | Why                                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cloudflare Workers + Static Assets** | Free tier; serves the SPA _and_ `/api/auth/*` from **one origin**, so `HttpOnly` cookies just work                                                |
| **Hono**                               | Small router built for Workers                                                                                                                    |
| **GitHub App** (not an OAuth App)      | Least privilege: only Contents, Metadata and Repository-creation permissions, optionally limited to selected repos; short-lived (8 h) user tokens |

---

## 3. Architecture

### 3.1 Big picture

```mermaid
flowchart LR
  subgraph Browser["Browser (your device)"]
    UI["React UI<br/>gallery · lightbox · settings"]
    Store["App store (Zustand)<br/>keys live here, in memory"]
    Pool["Worker pool (Comlink)<br/>hash · EXIF · thumbs · zstd · AES"]
    KDF["Argon2id worker"]
    SW["Service Worker<br/>app shell + /stream/*"]
    IDB[("IndexedDB<br/>encrypted cache")]
    UI --> Store --> Pool
    Store --> KDF
    Store <--> IDB
    SW <-. "MessageChannel:<br/>'give me chunk i'" .-> Store
  end
  subgraph CF["Cloudflare (one origin)"]
    Assets["Static assets<br/>(the built SPA)"]
    Worker["Worker: /api/auth/*<br/>stateless OAuth BFF"]
  end
  GH[("github.com<br/>OAuth")]
  API[("api.github.com<br/>repovault-index<br/>repovault-data-0001…")]
  Browser -- "HTML/JS/WASM" --> Assets
  Browser -- "login · token · logout<br/>(sealed cookies)" --> Worker
  Worker -- "code exchange · refresh · revoke" --> GH
  Store -- "ciphertext only (CORS)" --> API
```

Key properties:

- **One origin.** The SPA and the auth API share `https://repovault.<sub>.workers.dev`. Cookies
  can be `__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`, and CSRF is easy to stop.
- **Data path ≠ auth path.** The Worker never sees vault data. The browser talks to
  `api.github.com` directly (GitHub allows CORS).
- **Stateless server.** No database. All server state lives in two encrypted cookies.

### 3.2 Storage layout on GitHub

```
repovault-index/                 (private)
  README.md                      plaintext, says "this is encrypted, don't edit"
  vault.json                     plaintext: KDF parameters + wrapped keys (no secrets)
  manifest/root.enc              encrypted: shards, albums, settings, partition pointers
  manifest/files/2026-12.enc     encrypted: file entries uploaded in Dec 2026
  manifest/files/2027-01.enc     …one partition per upload month

repovault-data-0001/              (private, ~800 MB)
  README.md
  c/3f/3fa9…e1                   encrypted chunk (RVC1 object)
  c/a0/a01b…77
  t/5c/5c02…9d                   encrypted thumbnail pack (one per upload batch)

repovault-data-0002/              created automatically when 0001 is full
```

### 3.3 Layers inside the browser

```mermaid
flowchart TB
  subgraph UI["UI layer (src/pages, src/components)"]
    Landing; SetupWizard; Unlock; Library; Settings; Gallery; Lightbox; UploadPanel
  end
  subgraph App["App layer (src/store.ts)"]
    StateMachine["phase: loading · signed-out · needs-install · setup · locked · unlocked"]
    LibraryObj["Library = { manifest, reader, uploader, streams, ctx }<br/>exists only while unlocked"]
  end
  subgraph Vault["Vault services (src/vault)"]
    ManifestStore; Uploader; VaultReader; StreamServer; library_ts["library.ts (favorites, trash, albums)"]; maintenance_ts["maintenance.ts (fsck, reclaim, export)"]; service_ts["service.ts (detect, setup, shards)"]
  end
  subgraph Libs["Packages"]
    Core["@repovault/core<br/>crypto · RVC1 · manifest · merge · classify"]
    Github["@repovault/github<br/>client · commitTree · RateBudget"]
  end
  UI --> App --> Vault --> Libs
```

`packages/core` has **no DOM and no network**. It's pure functions over bytes, which makes it easy
to test and to port (the Python tool mirrors it).

### 3.4 The app as a state machine

```mermaid
stateDiagram-v2
  [*] --> loading
  loading --> signed_out: no session cookie
  loading --> needs_install: GitHub App not installed
  loading --> setup: no vault.json yet
  loading --> locked: vault.json found
  signed_out --> loading: Continue with GitHub
  needs_install --> loading: install app
  setup --> unlocked: wizard finished
  locked --> unlocked: passphrase / recovery key OK
  unlocked --> locked: Lock · auto-lock (inactivity)
  unlocked --> signed_out: Sign out
```

When the vault locks, the `Library` object is disposed: uploads are cancelled, every decrypted
`blob:` URL is revoked, stream tokens are invalidated, workers are terminated, and the key is
dropped. Nothing decrypted survives a lock.

---

## 4. Code map

| Path                                                        | Responsibility                                                                         |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `packages/core/src/bytes.ts`                                | Byte helpers: base64/base32/hex, secure random, concat                                 |
| `packages/core/src/crypto.ts`                               | AES-GCM, HKDF, Argon2id, KDF calibration and bounds                                    |
| `packages/core/src/keys.ts`                                 | Key hierarchy (`manifestKey`, `fileKey`, `thumbKey`), random IDs and object paths      |
| `packages/core/src/vault.ts`                                | `vault.json`: create, unlock, change passphrase, new recovery key                      |
| `packages/core/src/rvc1.ts`                                 | The RVC1 encrypted-object format                                                       |
| `packages/core/src/file.ts`                                 | Chunking + per-chunk compression + encryption, and the reverse                         |
| `packages/core/src/compression.ts`                          | gzip/zstd codecs, compression policy, the 5% rule                                      |
| `packages/core/src/thumbpack.ts`                            | Thumbnail packs                                                                        |
| `packages/core/src/manifest.ts`                             | Manifest types, canonical JSON, **merge (CRDT-style join)**, seal/open                 |
| `packages/core/src/classify.ts`                             | File type detection from magic bytes                                                   |
| `packages/github/src/client.ts`                             | GitHub REST client, `commitTree` (optimistic concurrency), `listTree`, `squashHistory` |
| `packages/github/src/budget.ts`                             | Sliding-window rate budget                                                             |
| `packages/github/testing/fake-github.ts`                    | In-memory GitHub used by tests (git objects, refs, fast-forward checks)                |
| `apps/worker/src/auth.ts`                                   | `/api/auth/login · install · callback · token · logout`                                |
| `apps/worker/src/seal.ts`                                   | Encrypted cookies, PKCE                                                                |
| `apps/web/src/lib/session.ts`                               | In-memory access token, cross-tab refresh lock                                         |
| `apps/web/src/vault/kdf*.ts`                                | Argon2id in a Web Worker                                                               |
| `apps/web/src/vault/service.ts`                             | Detect vault, set up repos, write `vault.json`, create data shards                     |
| `apps/web/src/vault/manifest-store.ts`                      | In-memory manifest, optimistic edits, batched merge-on-conflict commits                |
| `apps/web/src/vault/uploader.ts`                            | The upload pipeline                                                                    |
| `apps/web/src/vault/media.ts`, `media.worker.ts`, `pool.ts` | Worker-side media and crypto work, and the pool that schedules it                      |
| `apps/web/src/vault/heic.ts`, `zstd.ts`, `video.ts`         | Lazy codecs; video poster frames                                                       |
| `apps/web/src/vault/reader.ts`                              | Read path: thumbnails, chunks, originals, caching                                      |
| `apps/web/src/vault/streams.ts`, `range.ts`, `src/sw.ts`    | Video/download streaming through the Service Worker                                    |
| `apps/web/src/vault/library.ts`                             | Favorites, trash, purge, albums, stats                                                 |
| `apps/web/src/vault/maintenance.ts`                         | Usage, fsck, orphan cleanup, reclaim space, zip export                                 |
| `apps/web/src/vault/cache.ts`                               | IndexedDB LRU cache and job store                                                      |
| `tools/decrypt-py/`                                         | Offline decryptor (Python)                                                             |

---

## 5. Flows, step by step

### 5.1 Sign-in (GitHub App user authorization through a BFF)

"BFF" = _backend for frontend_: a small server that holds secrets on behalf of a browser app.

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant W as Worker (/api/auth)
  participant G as github.com
  B->>W: GET /api/auth/login
  W->>W: state = random 32 B, verifier = random 48 B<br/>challenge = base64url(SHA-256(verifier))
  W-->>B: 302 to GitHub + Set-Cookie __Host-rv_oauth = seal({state, verifier})
  B->>G: authorize?client_id&redirect_uri&state&code_challenge (S256)
  G-->>B: user approves → 302 /api/auth/callback?code&state
  B->>W: GET /callback (browser sends rv_oauth cookie)
  W->>W: unseal cookie, check state matches & not expired
  W->>G: POST access_token {code, client_secret, code_verifier}
  G-->>W: access_token (8 h) + refresh_token (~6 months)
  W->>G: GET /user (login, avatar)
  W-->>B: 302 /app + Set-Cookie __Host-rv_session = seal({tokens, login})
  B->>W: POST /api/auth/token (Origin + X-RV-CSRF: 1)
  W-->>B: { access_token, expires_at }  → kept in memory only
```

Why each piece exists:

- **`state`** stops CSRF on the callback: an attacker can't make your browser complete _their_
  login.
- **PKCE** (`code_verifier` / `code_challenge`) means a stolen authorization `code` is useless
  without the verifier, which never left the Worker cookie.
- **Sealed cookies** (AES-GCM, see §6.17) let a stateless server "remember" things safely.
- **The access token lives only in JS memory.** It is never put in `localStorage` or a URL, so it
  can't leak through storage dumps, history or `Referer` headers.

### 5.2 Token refresh across tabs

GitHub user tokens last 8 hours. Refresh tokens are **single-use**: using one invalidates it and
issues a new one. Two tabs refreshing at once would make one of them fail. The fix has two layers:

1. **`navigator.locks.request('rv-token', …)`**: only one tab at a time asks for a token
   (the Web Locks API is a cross-tab mutex).
2. If a race still happens (the other tab already rotated it), the Worker answers **409 retry**
   instead of signing you out. The browser now holds the newer cookie, so a retry succeeds.

The Worker refreshes when fewer than 5 min remain; the page asks again when fewer than 6 min remain.
The GitHub client also retries a request **once** after a `401` with a freshly fetched token.

### 5.3 First-time setup

```mermaid
sequenceDiagram
  autonumber
  participant U as You
  participant B as Browser
  participant K as Argon2id worker
  participant G as GitHub API
  U->>B: choose passphrase (strength ≥ "Good")
  B->>K: createVault(passphrase)
  K->>K: calibrate Argon2id t (~1 s), DEK = random 32 B,<br/>recovery = random 32 B, wrap DEK twice, keyCheck
  K-->>B: vault.json + recovery key + DEK (non-extractable)
  B->>U: show recovery key (create button unlocks after download/copy)
  B->>G: create repovault-index, repovault-data-0001 (idempotent)
  B->>G: commit README to data repo
  B->>G: ONE commit to index: README + manifest/root.enc + vault.json (last)
```

`vault.json` is written **last** in a single commit. Its presence therefore means "setup is
complete", which makes setup safe to retry after a crash.

### 5.4 Unlock

1. Read `vault.json` (plaintext).
2. In a worker: KEK = Argon2id(passphrase) **or** HKDF(recovery key).
3. Unwrap the DEK with AES-GCM. If it fails, the **secret is wrong**.
4. Decrypt `keyCheck` with a key derived from the DEK. If it fails, **`vault.json` was tampered with**.
5. Import the DEK as a non-extractable `CryptoKey` (it goes back to the page by structured clone).
6. Load `manifest/root.enc`, then every partition (cache-first), into memory.

### 5.5 Upload pipeline

```mermaid
flowchart TD
  A[File selected / dropped] --> F["fingerprint = SHA-256(name‖size‖mtime)<br/>→ job record in IndexedDB"]
  F --> Q[queue: ≤ 4 files in flight]
  Q --> S["sniff first 32 bytes → kind/mime"]
  S --> H["streaming SHA-256 of content (worker)"]
  H --> D{"already in vault<br/>or in this batch?"}
  D -- yes --> Dup[mark 'Already in vault']
  D -- no --> M["EXIF date · dimensions<br/>thumbnail 400 px · preview 1600 px<br/>(HEIC via libheif, video poster)"]
  M --> SS{"Space Saver on<br/>and JPEG/PNG/HEIC?"}
  SS -- "AVIF ≥ 5% smaller" --> AV[payload = AVIF]
  SS -- no --> OR[payload = original]
  AV --> P
  OR --> P["pick shard + reserve bytes<br/>(rollover if full)"]
  P --> C["for each 8 MiB chunk (≤ 3 in parallel):<br/>compress? → encrypt (RVC1) → createBlob"]
  C --> R[ready list]
  R --> B{"20 files or 64 MiB<br/>or 30 s or queue empty?"}
  B -- yes --> T["thumbnail pack → blob<br/>ONE data commit (chunks + pack)"]
  T --> MF["ONE manifest commit<br/>(entries + shard bytesUsed)"]
  MF --> Done[done · job record removed]
```

**Order matters:** data is committed _before_ the manifest points at it. A crash in between
leaves unreferenced objects (which fsck cleans up), never a manifest entry pointing at missing
data.

### 5.6 Reading: gallery, lightbox, download

- **Gallery:** entries are sorted by capture date and grouped by month. Only visible rows are
  rendered. Each tile asks the `VaultReader` for its thumbnail: fetch the thumbnail **pack** once
  (memory → IndexedDB → GitHub), slice out the record, decrypt it, and turn it into a `blob:` URL.
- **Lightbox:** show the 1600 px preview (or the thumbnail) immediately, and fetch and decrypt the
  original on zoom.
- **Download / video:** stream through the Service Worker (§5.7); fall back to an in-memory blob.

### 5.7 Video streaming through the Service Worker

A `<video>` element needs a URL that supports **HTTP Range requests** (seeking). The decrypted
video doesn't exist anywhere as a file, so the Service Worker fakes one:

```mermaid
sequenceDiagram
  participant V as <video src=/stream/T/clip.mp4>
  participant SW as Service Worker
  participant P as Page (unlocked)
  participant GH as GitHub
  V->>SW: GET /stream/T/… Range: bytes=52428800-
  SW->>P: {op: meta, token T} (MessageChannel)
  P-->>SW: size, mime, chunkSize
  SW->>SW: planRange → bytes 52428800..(next 2 chunks)
  loop each needed chunk
    SW->>P: {op: chunk, index 6}
    P->>GH: blob (if not cached)
    P->>P: decrypt + verify chunk 6
    P-->>SW: bytes (transferred, zero-copy)
    SW-->>V: slice of chunk 6
  end
  Note over SW,V: 206 Partial Content + Content-Range
```

The SW **never holds a key**. It only relays. If the vault is locked, the page answers "locked"
and the SW returns 401.

### 5.8 Two tabs (or devices) writing at once

Every manifest commit is built on the **current head** of the index repo. If someone else moved
the head first, GitHub rejects our ref update as "not a fast-forward". We then re-read their
version, **merge** it with ours (the merge never loses either side's edits, §6.10), and try again.
See §6.11.

### 5.9 Delete, purge, reclaim

| Action                         | What happens                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Move to trash                  | `deletedAt` set in the manifest. Nothing removed                                                                                        |
| After 30 days / Delete forever | Chunk paths removed from the data repo tree (a commit), then a **tombstone** entry (`purgedAt`, name wiped)                             |
| Reclaim space                  | Remove orphans, then **squash** each repo's history into one commit so old blobs become unreachable and GitHub can garbage-collect them |

### 5.10 Offline recovery

Clone your repos, then `repovault-decrypt --vault repovault-index --data repovault-data-* --out restored`.
The Python tool re-implements the format independently and verifies everything (§9).

---

## 6. Algorithms in depth

Each subsection says **what** the algorithm is, **why** it was chosen, and **where** to find it
in the code.

### 6.1 AES-256-GCM: authenticated encryption

**What.** AES is a block cipher. GCM (Galois/Counter Mode) turns it into an **AEAD**
(_Authenticated Encryption with Associated Data_):

```
ciphertext‖tag = AES-GCM-Encrypt(key, nonce, plaintext, AAD)
```

- **Counter mode** encrypts: keystream = AES(key, nonce‖counter), ciphertext = plaintext ⊕ keystream.
- **GHASH** (a polynomial MAC over GF(2¹²⁸)) computes a 16-byte **tag** over the AAD and the
  ciphertext. Decryption recomputes it and **refuses** to return anything if one bit differs.
- **AAD** is data that is _authenticated but not encrypted_. RepoVault uses it to **bind** each
  ciphertext to its context, so a valid ciphertext can't be moved somewhere else.

**Rules followed:**

- A **fresh random 96-bit nonce** for every encryption. Reusing a (key, nonce) pair in GCM is
  catastrophic (it leaks the XOR of plaintexts and allows forgeries). With random 96-bit nonces
  the collision risk stays negligible for far more messages than a vault will ever have, and
  per-file keys (§6.2) shrink the risk further.
- **AAD everywhere** (see the table in §6.6).

_Code:_ `packages/core/src/crypto.ts` (`aesGcmEncrypt/Decrypt`).

### 6.2 HKDF: one secret, many keys

**What.** HKDF (RFC 5869) is a key-derivation function built from HMAC-SHA-256:

```
PRK = HMAC(salt, IKM)                     # extract: concentrate entropy
OKM = HMAC(PRK, info ‖ 0x01)              # expand: one 32-byte key per (salt, info)
```

**Why.** Using one key for everything is bad hygiene. HKDF gives independent keys from the one
master **DEK** (_Data Encryption Key_), and the derivation is deterministic, so nothing extra is
stored:

```mermaid
flowchart TD
  PW[passphrase] -->|Argon2id| KEKp[KEK_pass]
  RK[recovery key 32 B] -->|"HKDF info=rv/recovery/v1"| KEKr[KEK_rec]
  KEKp -->|AES-GCM unwrap| DEK
  KEKr -->|AES-GCM unwrap| DEK[("DEK<br/>32 random bytes")]
  DEK -->|"HKDF info=rv/check/v1"| Kc[K_check → keyCheck]
  DEK -->|"HKDF info=rv/manifest/v1"| Km[K_manifest]
  DEK -->|"HKDF salt=fileId info=rv/file/v1"| Kf["K_file(id) — per file"]
  DEK -->|"HKDF salt=fileId info=rv/thumb/v1"| Kt["K_thumb(id) — per file"]
```

Every file gets its **own key** (salt = its random 128-bit ID). The `info` labels are versioned
(`/v1`), which allows algorithm agility later.

_Code:_ `packages/core/src/keys.ts`.

### 6.3 Argon2id: making passphrase guessing expensive

**What.** A _memory-hard_ password-hashing function (winner of the Password Hashing
Competition). It fills `m` KiB of RAM with pseudo-random blocks that depend on each other, `t`
passes over it, using `p` lanes. "id" = a hybrid of Argon2i (side-channel resistant first pass)
and Argon2d (data-dependent, GPU-resistant).

**Why memory-hard?** Attackers guess passwords on GPUs/ASICs with thousands of cores. Each guess
needs 64 MiB of fast memory, so parallel guessing becomes very expensive.

**Parameters:** `m = 65536` KiB (64 MiB), `p = 1`, and `t` **calibrated per device**:

```
measure one run with t=3  →  elapsed ms
t = clamp(round(3 × 1000 ms / elapsed), 3, 12)      # aim for ≈ 1 s on this device
```

(`calibrateKdf` in `crypto.ts`.) Readers **enforce bounds**: reject `m < 64 MiB, t < 3` (weak)
and `m > 1 GiB, t > 64, p > 4` (a hostile `vault.json` trying to freeze your browser). The
passphrase is **Unicode-normalized (NFC)** first, so "é" typed as one code point (Windows) or as
"e + accent" (macOS) gives the same key.

It runs in a **Web Worker** so the UI doesn't freeze for that second.

### 6.4 Key wrapping, the recovery key, and keyCheck

- **Envelope encryption.** The DEK is random. It's stored twice, each time **wrapped**
  (encrypted) by a different KEK: `AES-GCM(KEK, nonce, DEK, AAD = "rv/wrap/v1:<slot>")`.
  - Changing the passphrase **re-wraps** the DEK: O(1), no file is re-encrypted.
  - New recovery key: replace the `recovery` slot.
  - The AAD names the slot, so a passphrase-wrapped blob can't be swapped into the recovery slot.
- **Recovery key** = 32 random bytes, shown in **base32** (A–Z, 2–7: no 0/1/8, which look like
  O/I/B) as 13 groups of 4. The parser ignores case, spaces and dashes and maps 0→O, 1→I, 8→B to
  forgive typos.
- **keyCheck** = an encryption of a known string under `K_check`. It separates two failures:
  - unwrap fails → **wrong passphrase**;
  - unwrap works but keyCheck fails → **`vault.json` was modified**.

### 6.5 Chunking

A file of `size` bytes with chunk size `cs` (8 MiB) has `max(1, ⌈size / cs⌉)` chunks. Chunk _i_
covers bytes `[i·cs, min(size, (i+1)·cs))`. An empty file still has one (empty) chunk, so every
file has a "final" chunk.

**Why 8 MiB:** GitHub warns above 50 MiB per file and the blob API is base64 JSON (+33%). 8 MiB
keeps requests small and retries cheap, and keeps memory bounded: at most about
`chunk size × chunks in flight` (≈ 4 files × 3 chunks × 8 MiB), never the whole file.

The file is read with `Blob.slice()`, so a 4 GB video is never fully in memory.
_Code:_ `packages/core/src/file.ts` (`encryptChunkAt`, `chunkCount`).

### 6.6 RVC1: the encrypted object format

Every chunk and manifest object is an **RVC1** object:

```
0   "RVC1"  magic
4   01      version
5   flags   bit0 compressed, bit1 final chunk
6   0000    reserved
8   index   u32  ┐
12  total   u32  ├─ which chunk of how many
16  length  u32  ┘  plaintext length before compression
20  nonce   12 B
32  AES-GCM(ciphertext ‖ tag)        AAD = bytes[0..32) ‖ context
```

The **whole header is AAD**, so it can't be changed without detection. _Context_ = the 16-byte
fileId (chunks) or the repo path (manifest objects). Then:

| Attack                                          | Why it fails                                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------- |
| Flip any byte                                   | GCM tag check fails                                                           |
| Swap chunks between two files                   | AAD contains the fileId, and per-file keys differ                             |
| Reorder chunks of one file                      | Reader checks header `index` = expected index                                 |
| Drop the last chunk (truncate)                  | Reader checks `total` = manifest's count and `final == (i = total−1)`         |
| Move `files/2026-11.enc` to `files/2026-12.enc` | AAD contains the path                                                         |
| Decompression bomb                              | Decompress with a hard limit of the declared `length`, require an exact match |

### 6.7 Compression policy (and honesty)

1. **Policy by type** (`compressionPolicy`): JPEG/PNG/MP4/ZIP/DOCX… are already compressed, so
   store them as-is (general compressors save 0–3%). Text, CSV, JSON, logs, BMP, TIFF, WAV and RAW
   use **zstd** (level 6).
2. **Per-chunk "5% rule"**: compress the chunk; keep the result only if
   `compressed ≤ 0.95 × original` (`worthCompressing`). Otherwise store it raw. The RVC1 `compressed`
   flag records the choice per chunk.
3. Compression happens **before** encryption (encrypted data is random and can't be compressed).
4. The UI only shows real savings (`original − stored`).

**zstd vs gzip:** zstd gives a better ratio _and_ is faster. gzip (native `CompressionStream`)
remains readable for older entries. The manifest records the algorithm **per file**
(_algorithm agility_).

### 6.8 Content hashing, dedupe and resume

- **SHA-256 of the full content**, streamed in 4 MiB slices with an _incremental_ hasher
  (`hash-wasm`): `init → update(slice) … → digest`. Memory stays constant for any size.
- **Dedupe:** if a live entry already has that hash, the file is skipped ("Already in vault").
  An in-flight set catches duplicates within the same selection.
- **Resume fingerprint:** `SHA-256(name ‖ size ‖ lastModified)`, stored in IndexedDB _before_
  upload and removed after commit. After a reload, "N files didn't finish" = remaining
  fingerprints. Re-selecting the files re-uploads only what's missing, because the rest dedupe.
  Only hashes are stored, never names.

### 6.9 File-type detection (magic bytes)

The browser's `File.type` comes from the extension and is often wrong or empty. `classify()`
reads the **first 32 bytes** and matches signatures:

| Bytes                                              | Type                                     |
| -------------------------------------------------- | ---------------------------------------- |
| `FF D8 FF`                                         | JPEG                                     |
| `89 50 4E 47`                                      | PNG                                      |
| `RIFF….WEBP` / `RIFF….WAVE` / `RIFF….AVI `         | WebP / WAV / AVI                         |
| `….ftyp` + brand (`heic`, `avif`, `qt  `, `M4A `…) | HEIC / AVIF / MOV / M4A / else MP4       |
| `1A 45 DF A3`                                      | WebM/Matroska                            |
| `%PDF`, `PK\x03\x04`, `7z`, `1F 8B`                | PDF, ZIP (Office by extension), 7z, gzip |
| `ID3` / `FF Fx`, `fLaC`, `OggS`                    | MP3, FLAC, Ogg                           |

Then `kindOf(mime)` → image / video / audio / document / other. _Code:_ `packages/core/src/classify.ts`.

### 6.10 The manifest merge: a CRDT-style join

The manifest can be edited by several tabs/devices with no server to coordinate them. The merge
function is designed as a **join-semilattice** (the math behind state-based CRDTs). That means
`merge` is:

- **commutative:** `merge(a, b) = merge(b, a)`
- **associative:** `merge(merge(a, b), c) = merge(a, merge(b, c))`
- **idempotent:** `merge(a, a) = a`

Together these guarantee that **all replicas converge to the same state no matter the order or
how often merges happen**. These laws are checked with **property-based tests** (fast-check
generates thousands of random manifests).

How each item is merged (each rule is "pick the max under a total order", which is what makes it
a join):

| Item               | Rule                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------- |
| File entry (by id) | max by `(purged?, purgedAt, updatedAt, canonicalJSON)`: **purge wins**, then last-writer-wins |
| Album (by id)      | max by `(updatedAt, canonicalJSON)`                                                           |
| Shard (by id)      | `bytesUsed = max`, `sealed = OR`, `createdAt = min`                                           |
| Root               | `rev = max`, settings from the newer root                                                     |

Details worth understanding:

- **LWW (last-writer-wins)** on `updatedAt`. Ties are broken by comparing **canonical JSON**
  (keys sorted, no whitespace), so the result is deterministic even with identical timestamps.
- **Sticky tombstones:** a purged entry beats any live version. Without this, an old device that
  favorites a photo could "resurrect" a file whose chunks are already deleted.
- **Clock skew:** if your laptop clock is behind, your edit could lose to the version it edited.
  So edits use `updatedAt = max(now, previous + 1 ms)` (`after()` in `library.ts`).
- **Counters inside a join:** `bytesUsed = max` alone would lose concurrent additions. That's why
  root edits are _functions_ (`root ⇒ root'`) re-applied **after** merging with the remote state
  (§6.11). Each upload's "+N bytes" is applied exactly once, on top of the merged value.

### 6.11 Optimistic concurrency on git (`commitTree`)

Git refs give us a **compare-and-swap**: updating `refs/heads/main` without `force` only succeeds
if the new commit's parent is the current head (fast-forward).

```
loop (max 5 attempts):
  head  = GET ref
  build = callback(head)            # read state at head, merge, produce file changes
  tree  = POST trees (base = head's tree, changes)
  commit= POST commits (tree, parent = head)
  PATCH ref → commit (force: false)
    ok   → done
    422 not fast-forward → sleep(random(0..250·2^attempt) ms)   # exponential backoff + jitter
                            and loop: rebuild on the new head
```

- **Optimistic** = assume no conflict, detect it at the end, retry. That fits here because
  conflicts are rare.
- **Exponential backoff with jitter** stops two tabs retrying in lockstep forever.
- The manifest's `build` step does **read-merge-write** each attempt. Data commits just re-apply
  their (unique, random) paths.
- **Batching** edits into one commit (`ManifestStore.edit` collects everything in the same tick
  and while a commit is in flight) cuts API calls and conflicts.

### 6.12 Rate budget: a sliding-window limiter

GitHub has _secondary rate limits_ on content creation (roughly 80/min, 500/h). RepoVault stays
under them **itself** (70/min, 450/h) instead of getting blocked:

```
stamps = timestamps of past write requests (last hour)
waitMs():
  if (#stamps in last 60 s ≥ 70):  wait until the 70th-most-recent stamp leaves the minute window
  if (#stamps in last hour ≥ 450): wait until the 450th-most-recent leaves the hour window
acquire(): while waitMs() > 0: report wait to UI, sleep; then push now
```

This is a **sliding-window log** limiter: exact, and simple at this scale. If GitHub still
answers with a rate-limit error, the Octokit throttling plugin waits out GitHub's `retry-after`.
_Code:_ `packages/github/src/budget.ts`.

### 6.13 Upload scheduling and bounded parallelism

- **Two levels of concurrency:** ≤ 4 files at once, and inside each file ≤ 3 chunks at once
  (a small pool of async "workers" pulling `next++` from a shared counter).
- **Worker pool** of `clamp(cores − 1, 1, 4)` Web Workers. Each task goes to the **least-busy**
  worker (smallest in-flight count): a simple greedy load balancer.
- **Pause / cancel gates:** before each expensive step, `await gate(task)`. If paused, it waits on
  a promise that `resume()` resolves; if cancelled, it throws, and cleanup runs in `finally`.
- **Batch flush triggers:** 20 files, or 64 MiB stored, or 30 s timer, or queue drained. Flushes
  are **serialized** through a promise chain so commits never overlap.

### 6.14 Shard rollover (bin packing, simplified)

Each data repo ("shard") is capped (~800 MB) to respect GitHub's repo-size guidance.

```
pickShard(file):                       # serialized with a promise-chain mutex
  open = last unsealed shard
  used = open.bytesUsed + reserved[open]          # reserved = bytes of files in flight
  if used > 0 and used + file.size > cap:
       create repo data-(n+1) (idempotent) · seal `open` · add new shard (manifest edit)
  reserved[target] += file.size
release(file): reserved[target] -= file.size     # after commit, failure or cancel
```

This is **"next-fit" bin packing**: always fill the current bin; open a new one when the item
doesn't fit. A file never spans shards, and a file bigger than the cap gets an empty shard to
itself. The **reservation** is the key idea: without it, 4 parallel uploads would all "fit" into
the same almost-full shard.

### 6.15 Thumbnail packs

Uploading a 20 KB thumbnail per photo would cost one API call each. Instead, each batch's
thumbnails are concatenated into **one pack**:

```
pack = record₁ ‖ record₂ ‖ …     record = nonce(12) ‖ AES-GCM(K_thumb(id), thumb, AAD = id ‖ "thumb")
manifest entry.thumb = { pack path, packSha, offset, length }
```

Reading = fetch the pack once (cached), then **slice `[offset, offset+length)`** and decrypt.
A 500-photo gallery costs about 25 requests instead of 500.

### 6.16 Image processing

- **Decode:** `createImageBitmap(file, {imageOrientation: 'from-image'})` applies the EXIF
  orientation, so portrait photos aren't sideways. HEIC falls back to **libheif** (WASM) → RGBA
  pixels → `ImageData` → bitmap.
- **Resize:** `scale = min(1, maxSide / max(w, h))` keeps the aspect ratio. Draw on an
  `OffscreenCanvas` (available in workers) with high-quality smoothing.
- **Encode:** WebP at quality 0.75; if the browser can't encode WebP (Safari), JPEG.
- **Video poster:** a hidden `<video>` seeks to `min(1 s, 10% of duration)`, and that frame is
  captured.
- **Space Saver (AVIF):** decode → pixels → AVIF (AV1 intra-frame) at quality 65. Kept only if
  ≥ 5% smaller. The manifest records `transform.lossy`.

### 6.17 Sealed cookies, PKCE and CSRF (server side)

- **Seal** = `base64url(nonce ‖ AES-GCM(key, nonce, JSON, AAD = purpose))`. The **purpose** in the
  AAD ("oauth" vs "session") stops one cookie type being replayed as the other. `unseal` returns
  `null` on any failure and never throws on attacker input.
- **PKCE S256:** `challenge = base64url(SHA-256(verifier))` is sent to GitHub, and the verifier is
  revealed only at code exchange.
- **CSRF on `/token` and `/logout`:** require `Origin == APP_ORIGIN` **and** a custom header
  `X-RV-CSRF: 1`. A custom header forces a CORS preflight, which another site can't pass.
- **Cookie flags:** `__Host-` prefix (must be Secure, Path=/, no Domain), `HttpOnly` (JS can't
  read it), `SameSite=Strict` for the session and `Lax` for the 10-minute OAuth cookie (it must
  survive the redirect back from github.com).

### 6.18 Caching: two LRUs

- **IndexedDB cache (encrypted bytes, by blob SHA):** a _content-addressed_ store. Since a SHA
  names exact content, cached data never goes stale. Each `get` updates a last-access time.
  When the total passes 500 MB, delete oldest-accessed entries until under **80%** of the cap
  (hysteresis, so it doesn't evict on every insert). Objects bigger than cap/4 are never cached.
- **Decrypted `blob:` URL LRU** (400 entries) in a `Map` (insertion order = recency): evict and
  `URL.revokeObjectURL` the oldest. Everything is revoked on lock.
- **In-flight dedupe:** concurrent requests for the same SHA share one promise.

### 6.19 Virtualized grid layout

```
cols = max(2, floor((width + gap) / (tile + gap)))
rows = flatten(for each month: [header row] + chunks of `cols` entries)
```

The virtualizer knows each row's height (header 44 px, tile row = tile + gap) and renders only
rows intersecting the viewport (+ overscan 4). DOM size stays constant whatever the library size.
Width comes from a `ResizeObserver`.

### 6.20 HTTP Range planning (streaming)

```
Range: bytes=S-E    → [S, min(E, size−1)]
Range: bytes=S-     → [S, size−1]
Range: bytes=-N     → [size−N, size−1]     (suffix range)
invalid / S ≥ size  → 416

then trim: end ≤ (floor(S / cs) + 2) · cs − 1      # at most 2 chunks per response
chunk index for a byte = floor(pos / cs); slice within chunk = [pos − i·cs, min(len, E − i·cs + 1))
```

Returning a _shorter_ 206 than requested is valid HTTP, and media players simply ask for the next
range. That keeps memory bounded. _Code:_ `apps/web/src/vault/range.ts`.

### 6.21 fsck and Reclaim space

- **fsck** = set comparison. Build `wanted = {(repo, path) → sha}` from all live manifest entries;
  list each shard's tree recursively (one API call per shard). Then
  `missing = wanted − tree` (or a SHA mismatch), and `orphans = tree's c/, t/ paths − wanted`.
  The manifest is refreshed first, so another device's fresh upload isn't flagged as an orphan.
- **Reclaim space:** git keeps every old blob reachable from history. Create a **parentless
  commit** with the current tree and **force-move** the branch to it. Old blobs become unreachable,
  and GitHub's garbage collector frees them eventually. Before the force push the head is re-read;
  if it moved, the operation aborts (a guard against clobbering a concurrent write).

### 6.22 Streaming zip export

`client-zip` takes an **async generator** of `{name, input: ReadableStream}` and produces a zip
stream. Each file's stream pulls and decrypts one chunk at a time. With the File System Access API
(`showSaveFilePicker`) the zip is piped straight to disk with flat memory. Names are sanitized and
de-duplicated (`photo.jpg`, `photo (2).jpg`), and a `manifest.json` lists names, dates and albums.

---

## 7. Data model reference

**`vault.json`** (plaintext, no secrets):

```jsonc
{
  "format": "repovault",
  "version": 1,
  "createdAt": "…",
  "kdf": { "alg": "argon2id", "m": 65536, "t": 5, "p": 1, "salt": "<16 B base64>" },
  "wrappedKeys": [
    { "id": "passphrase", "alg": "A256GCM", "nonce": "…", "ct": "…" },
    { "id": "recovery", "alg": "A256GCM", "nonce": "…", "ct": "…" },
  ],
  "keyCheck": "<nonce ‖ ciphertext>",
}
```

**Root** (`manifest/root.enc`, encrypted):

```ts
{ version: 1, rev, updatedAt,
  shards:     [{ id: '0001', repo: 'repovault-data-0001', bytesUsed, sealed, createdAt }],
  partitions: [{ key: '2026-12', path: 'manifest/files/2026-12.enc', blobSha, count, bytes }],
  albums:     [{ id, name, createdAt, updatedAt, deletedAt? }],
  settings:   { chunkSize, shardCapBytes, spaceSaver } }
```

**FileEntry** (inside a partition):

```ts
{ id /*32 hex*/, name, mime, kind, size, sha256,
  capturedAt?, uploadedAt, updatedAt, width?, height?, durationSec?,
  albumIds, favorite, deletedAt?, purgedAt?,
  transform: { compression: 'none'|'gzip'|'zstd', lossy?: { from, to, quality } },
  chunkSize,
  chunks: [{ i, shard, path, blobSha, encSize, plainSize, compressed }],
  thumb?:   { shard, pack, packSha, offset, length },
  preview?: { … } }
```

Partitions are keyed by **upload month**. That's stable (unlike capture date, which can be
missing) and keeps each encrypted object small, so an edit re-uploads one month, not everything.

---

## 8. Security model

**Protects against:** GitHub or repo compromise, stolen GitHub tokens (data stays encrypted),
passive network observers, tampering (every byte authenticated), a malicious `vault.json` (KDF
bounds).

**Does not protect against:** a malicious update of the web app itself (mitigation: self-host,
offline decryptor), a compromised device, weak passphrases, metadata (sizes, counts, timing).

**Web hardening:**

- Strict CSP: only same-origin scripts, `wasm-unsafe-eval` for the WASM codecs, and network
  access only to self + `api.github.com`.
- HSTS, `nosniff`, `Referrer-Policy: no-referrer`, COOP.
- No third-party scripts.
- A build step scans the bundle for secrets and token patterns.
- The Worker **fails closed** when misconfigured, and trims/normalizes its settings.

**No password reset.** Lose both passphrase and recovery key and the data is gone, by design.

---

## 9. Testing strategy

| Layer                | Technique                                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Crypto/format        | Round-trips; **tamper tests** (flip, swap, reorder, truncate); Argon2id known-answer test                              |
| Manifest merge       | **Property-based tests**: commutativity, associativity, idempotence on random manifests                                |
| Format stability     | **Test vectors** (`v1.json`) from a seeded RNG; CI fails if output changes                                             |
| GitHub interaction   | **FakeGitHub**: an in-memory git server (blobs, trees, commits, refs, fast-forward rules, injected races and failures) |
| Concurrency          | Forced races: a second tab commits during the first one's ref update; both edits survive                               |
| Codecs               | Real HEIC decode (fixture made by macOS `sips`), real AVIF encode, real zstd                                           |
| Worker               | OAuth flow, cookies, CSRF, refresh races, misconfiguration                                                             |
| **Cross-compat**     | The app builds a vault on FakeGitHub; **Python** restores every file byte-for-byte                                     |
| Security regressions | Tests that no module writes tokens to storage; bundle secret scan                                                      |

---

## 10. Build, deploy and operate

```sh
pnpm dev                 # Vite :5173 (proxies /api) + wrangler dev :8787
pnpm test                # all TS tests;  cd tools/decrypt-py && pytest
pnpm build               # web + worker + bundle secret scan
pnpm run deploy:prod     # checks + build + wrangler deploy
```

- **Hosting:** Cloudflare Workers Static Assets. Only `/api/*` runs Worker code (counts against
  the free quota). Everything else is a free static file.
- **Secrets:** `wrangler secret put` in prod, and `apps/worker/.dev.vars` locally (gitignored).
- **Caching:** `/assets/*` immutable (hashed names), `index.html` and `sw.js` no-cache.
- **Rollback:** `wrangler rollback`. **Logs:** `wrangler tail`.
- **CI:** typecheck, lint, tests + coverage, build, Python, and cross-compat. Deploy is a manual,
  approval-gated workflow.

---

## 11. How the project was built (phases)

| Phase | Delivered                                                                                             |
| ----- | ----------------------------------------------------------------------------------------------------- |
| 0     | Verified GitHub App behaviour with live spikes; monorepo, tooling, CI                                 |
| 1     | `packages/core`: crypto, RVC1, chunking, compression, manifest + merge, vectors, FORMAT.md            |
| 2     | Worker auth BFF, sessions, setup wizard, unlock, auto-lock                                            |
| 3     | Upload pipeline, worker pool, batching, rate budget, manifest store, gallery, lightbox, trash, albums |
| 4     | HEIC, shard rollover, SW streaming, PWA, settings, fsck, reclaim, export, key rotation                |
| 5     | zstd, AVIF Space Saver                                                                                |
| 6     | Python decryptor + cross-compat CI, protection explainer, production config and deploy                |

Every non-obvious choice and every deviation from the spec is written down in
[DECISIONS.md](DECISIONS.md).

---

## 12. Glossary

| Term               | Meaning                                                                    |
| ------------------ | -------------------------------------------------------------------------- |
| **AEAD**           | Encryption that also authenticates (detects any modification)              |
| **AAD**            | Data authenticated by an AEAD but not encrypted, used for binding context  |
| **Nonce**          | "Number used once": per-encryption random value                            |
| **DEK / KEK**      | Data-encryption key / key-encryption key (wraps the DEK)                   |
| **KDF**            | Key-derivation function (HKDF from keys, Argon2id from passwords)          |
| **BFF**            | Backend-for-frontend: server holding secrets for a browser app             |
| **PKCE**           | Proof Key for Code Exchange: binds an OAuth code to its requester          |
| **CRDT**           | Conflict-free replicated data type: replicas merge without coordination    |
| **LWW**            | Last-writer-wins                                                           |
| **Tombstone**      | A record that something was deleted, kept so the deletion merges correctly |
| **Shard**          | One data repo (`repovault-data-NNNN`)                                      |
| **Fast-forward**   | Ref update where the new commit descends from the old head                 |
| **Orphan**         | An object in a repo that no manifest entry references                      |
| **Virtualization** | Rendering only the visible part of a long list                             |
| **Service Worker** | Background script that can intercept the page's network requests           |

---

## 13. Suggested reading order and exercises

**Read the code in this order:**

1. `packages/core/src/crypto.ts` → `keys.ts` → `vault.ts` (keys)
2. `rvc1.ts` → `file.ts` (objects and chunks), with `test/rvc1.test.ts` (tamper tests)
3. `manifest.ts` + `test/manifest.test.ts` (merge laws)
4. `packages/github/src/client.ts` (`commitTree`) + `testing/fake-github.ts`
5. `apps/worker/src/auth.ts` + `seal.ts`
6. `apps/web/src/vault/manifest-store.ts` → `uploader.ts` → `reader.ts`
7. `apps/web/src/sw.ts` + `streams.ts` + `range.ts`
8. `tools/decrypt-py/repovault_decrypt/core.py`: the same format, in Python

**Exercises (great for learning):**

1. Flip one byte of a chunk in a test and watch which check catches it.
2. Write a property test that `mergeFileEntry` is idempotent, then break the rule (drop the
   `canonicalJson` tie-breaker) and watch fast-check find a counter-example.
3. In `client.test.ts`, inject a race with `beforeRefUpdate` and trace the retry loop.
4. Decrypt `packages/core/test/vectors/v1.json` by hand in a Python REPL with `cryptography`.
5. Change `MAX_SPAN_CHUNKS` to 1 and observe more Range requests when seeking a video.
6. Sketch how _sharing_ would work: wrap a file's key with a friend's X25519 public key (the
   roadmap item). Which manifest fields would you add, and what would you put in the AAD?
