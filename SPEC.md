# RepoVault — Build Specification for Claude Code

> **How to use this file:** put it in the root of an empty project folder as `SPEC.md`, open Claude Code there, and say:
> *"Read SPEC.md fully. Start with Phase 0. Don't skip the verification steps, and stop at the end of each phase for my review."*

You are building **RepoVault**: a zero-knowledge, end-to-end encrypted vault for photos, videos and files. It stores everything in **private GitHub repositories owned by the user**. Users sign in with GitHub. The app creates its own private repos automatically, then encrypts, optionally compresses, chunks and uploads files there. Users can browse, view and stream their files back in the browser.

Owner/author: **Yaswanth Gundamraju** (Data Engineer, Mastercard). Portfolio: https://gyaswanth2910.web.app/. This is a portfolio-grade project, so code quality, tests, docs and the security write-up matter as much as features.

---

## 0. Ground rules for you (Claude Code)

1. **Verify before you trust this spec.** Some GitHub and Cloudflare details may have changed. Phase 0 lists assumptions to check against current official docs. Record findings in `docs/DECISIONS.md` (ADR-lite: context → decision → consequences). If an assumption is false, use the documented fallback and tell me.
2. **Never put secrets in the client bundle or in git.** The GitHub client secret and cookie-encryption key live only in Cloudflare Worker secrets and in `.dev.vars`, which must be in `.gitignore`.
3. **Encrypted data and metadata never leave the browser unencrypted.** GitHub and the Worker must never see plaintext file contents, file names, thumbnails, keys or passphrases.
4. **Use WebCrypto for primitives.** Don't write your own crypto. WASM is only for Argon2id and compression.
5. **Ask me before you:** deploy to production, register anything on GitHub or Cloudflare (I do those steps manually; see §11), add a dependency over ~200 KB gzipped to the main bundle, or change the on-disk format after Phase 2.
6. Work phase by phase (§12). After each phase: typecheck, lint, run all tests, make small conventional commits, update `README.md` / `docs/`, and give me a short summary of what's done, what's verified and what's left.
7. TypeScript `strict: true` everywhere. No `any` without a comment explaining why.

---

## 1. Goals and non-goals

### Goals
- One-click **Sign in with GitHub**. On first run, auto-create the vault repos (private) and guide the user through creating a vault passphrase and recovery key.
- Upload images, videos and arbitrary files (drag-and-drop, file picker, folder upload, mobile share/picker). Includes **smart compression**, **client-side AES-256-GCM encryption**, chunking, and upload to GitHub.
- **Multi-vault sharding:** automatically roll over to new private repos (`repovault-data-0002`, …) as each one reaches a size cap.
- **Gallery:** fast virtualized grid of decrypted thumbnails, grouped by month, filterable by type. Lightbox image viewer, **streaming video playback with seeking**, download for other files.
- Albums, favorites, trash (soft delete, 30 days), search by file name.
- Change passphrase, recovery key, auto-lock, per-shard usage dashboard.
- **Export everything decrypted** (zip) and an **open file-format spec plus a standalone Python decryptor**, so users are never locked in.
- Installable **PWA**, responsive for mobile, dark mode, accessible.
- **$0 hosting** (see §3).

### Non-goals (v1)
- No server-side storage of user data or keys, and no database.
- No sharing between users, no public links, no collaborative albums. Design the key hierarchy so sharing can be added later.
- No video transcoding in v1 (see §6.3).
- No analytics or third-party scripts.

---

## 2. Architecture overview

```
┌──────────────────────── Browser (SPA + PWA) ─────────────────────────┐
│  React UI ── Zustand/TanStack Query ── Vault Core (pure TS)          │
│      │                                   ├─ crypto (WebCrypto, Argon2id)
│      │                                   ├─ chunk/format codec       │
│      │                                   ├─ manifest + merge         │
│      │                                   └─ shard manager            │
│  Web Worker pool (Comlink): hash → compress → encrypt → base64       │
│  Service Worker: /stream/<fileId> Range requests → fetch+decrypt     │
│  IndexedDB: encrypted chunk/thumb cache, upload jobs, settings       │
└───────────┬───────────────────────────────────────┬──────────────────┘
            │ same-origin /api/auth/*               │ direct HTTPS (CORS)
            ▼                                       ▼
┌──────────── Cloudflare Worker ─────────┐   ┌──────── api.github.com ────────┐
│ Hono router: OAuth code exchange,      │   │ REST: repos, git/blobs, trees, │
│ token refresh, logout. Stateless.      │   │ commits, refs                  │
│ Serves static assets (free).           │   │ User's private repos:          │
└────────────────────────────────────────┘   │  repovault-index               │
                                             │  repovault-data-0001 … 000N    │
                                             └────────────────────────────────┘
```

**Key principle:** file bytes go **browser ↔ api.github.com directly**. The Worker only handles authentication, which keeps it inside the free tier (10 ms CPU, 100k requests/day) and keeps it from ever touching user data.

---

## 3. Hosting decision (free tier)

**Use Cloudflare Workers with Static Assets** (or Cloudflare Pages + Pages Functions if Workers static assets doesn't fit; record which one in DECISIONS.md).

| Option | Static hosting | Server code for OAuth secret | Verdict |
|---|---|---|---|
| **Cloudflare Workers + Static Assets** | Free and unlimited static asset requests | Worker free tier: 100k requests/day, 10 ms CPU (token exchange is I/O-bound, so this is fine) | ✅ **Chosen.** Same origin means httpOnly cookies work cleanly |
| Firebase Hosting + Cloud Functions | Free (Spark) | Cloud Functions need the **Blaze** plan (billing account) | ❌ Needs a card |
| Vercel / Netlify | Free hobby tiers | Serverless functions with usage caps | OK alternative |
| GitHub Pages | Free | ❌ Can't hold a client secret | ❌ |

- Default domain: `repovault.<account>.workers.dev`. Custom domain optional later.
- Deploy with Wrangler from GitHub Actions (`cloudflare/wrangler-action`), **but only after I approve production deploys.**

---

## 4. Authentication and repo creation

### 4.1 Primary: GitHub App (least privilege)
Register a **GitHub App** (not an OAuth App). I'll do this manually; see §11.
- **Permissions:**
  - Repository → **Contents: Read & write**
  - Repository → **Metadata: Read** (mandatory)
  - **Repository creation** (the narrow permission for creating repos without full Administration). GitHub docs say the app automatically gets access to repos it creates. **Verify where this permission lives and how it behaves (Phase 0 spike).**
- **Expire user authorization tokens:** ON. User access tokens last 8 hours; refresh tokens last 6 months and rotate on every use.
- **Request user authorization (OAuth) during installation:** ON, so install and login happen in one flow.
- Webhooks: OFF. Installable by: any account.
- Callback URLs: `http://localhost:8787/api/auth/callback` and `https://<prod-domain>/api/auth/callback`.

**Phase 0 auth spike (mandatory).** Prove this sequence works with a test account before building the rest:
1. Install the app on a personal account with **"Only select repositories"** (find out whether selecting zero repos is allowed; if it isn't, document what the user must pick).
2. Use the user access token to call `POST /user/repos` with `private: true, auto_init: true`.
3. Confirm the same token can then write blobs, trees, commits and refs to the new repo **without** the user re-configuring the installation.

**Fallback if the spike fails:** use a classic **OAuth App with `repo` scope**. Disclose clearly on the login screen that this grants access to all private repos, and explain why. Keep the auth module behind an interface (`AuthProvider`) so either approach plugs in.

### 4.2 Token handling: backend-for-frontend (BFF) on the Worker
GitHub's token endpoint doesn't allow browser CORS calls, and the client secret must stay server-side. The Worker is stateless:

| Route | Behavior |
|---|---|
| `GET /api/auth/login` | Generate `state` (and PKCE S256 if GitHub supports it for this app type; verify). Put them in a short-lived `__Host-` cookie and 302 to `github.com/login/oauth/authorize`. |
| `GET /api/auth/callback` | Verify `state`, exchange `code` (with client secret) for access and refresh tokens. Store `{access_token, expires_at, refresh_token, refresh_expires_at}` **AES-GCM-encrypted with a Worker secret** in an `__Host-rv_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`). Redirect to `/app`. **Never put tokens in URLs.** |
| `POST /api/auth/token` | Requires header `X-RV-CSRF: 1` and a matching `Origin`. Decrypt the cookie, refresh if the access token is within 5 minutes of expiry (rotating the cookie), and return `{access_token, expires_at, login, avatar_url}`. The SPA keeps the access token **in memory only**. |
| `POST /api/auth/logout` | Clear the cookie and revoke the token via GitHub's application token revocation endpoint (verify the current endpoint). |

- Worker secrets: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `SESSION_COOKIE_KEY` (32 random bytes, base64), `APP_ORIGIN`.
- Use **Hono** for routing. No KV or database.

### 4.3 First-run and returning-user flow
1. Click "Continue with GitHub" → install/authorize → back to `/app`.
2. SPA fetches the token, then `GET /repos/{login}/repovault-index`.
   - **404** → **Setup wizard:** explain the passphrase vs GitHub login distinction (GitHub never sees the passphrase), create the passphrase (strength meter using `@zxcvbn-ts`, require a score ≥ 3), generate the **recovery key** (must be downloaded or copied and confirmed by retyping 4 random characters), create `repovault-index` and `repovault-data-0001` (both private, `auto_init: true`), write `vault.json` and an empty manifest, plus a plaintext `README.md` in each repo saying it's an encrypted RepoVault store, not to edit it manually, and how to decrypt with the open-source tool.
   - **200** → **Unlock screen** (passphrase or recovery key).
   - **403/404 on a repo the app should access** → show "Grant RepoVault access to this repo" with a link to the installation settings.
3. The repo name prefix (`repovault`) is configurable at setup and stored in local settings. The user can enter it on a new device.

---

## 5. Cryptography (zero-knowledge design)

### 5.1 Key hierarchy
```
passphrase ──Argon2id(salt, m=64MiB, t=3, p=1)──► KEK_pass ─┐
recovery key (256-bit random, Base32, grouped) ─HKDF─► KEK_rec ─┤ each wraps (AES-256-GCM)
                                                               ▼
                                     DEK (256-bit random master key, never stored raw)
                                                │ HKDF-SHA256 (non-extractable HKDF key)
       ┌──────────────────────┬─────────────────┴──────┬────────────────────────┐
  K_manifest            K_file(fileId)          K_thumb(fileId)         (future) K_share
  info="rv/manifest/v1" info="rv/file/v1"       info="rv/thumb/v1"
                        salt=fileId bytes       salt=fileId bytes
```
- Argon2id via **hash-wasm**. Calibrate on first setup so it takes ~0.5–1.5 s on the device, but never go below m=64 MiB, t=3. Store the parameters in `vault.json`.
- Changing the passphrase re-wraps the DEK only (O(1); no file is re-encrypted). Regenerating the recovery key does the same.
- **Unlocked state:** the DEK is imported as a **non-extractable** WebCrypto `CryptoKey` (HKDF). It's passed to workers and the service worker by structured clone. Auto-lock after inactivity (default 15 min, configurable) and on the "Lock" button. Locking drops all keys, revokes blob URLs, clears in-memory caches and tells the service worker to drop its keys.
- Optional "Remember on this device" (off by default): wrap the DEK with a non-extractable device key stored in IndexedDB. Explain the trade-off in the UI.

### 5.2 `vault.json` (plaintext, in `repovault-index`)
```json
{
  "format": "repovault", "version": 1, "createdAt": "ISO-8601",
  "kdf": { "alg": "argon2id", "m": 65536, "t": 3, "p": 1, "salt": "b64" },
  "wrappedKeys": [
    { "id": "passphrase", "alg": "A256GCM", "nonce": "b64", "ct": "b64" },
    { "id": "recovery",   "alg": "A256GCM", "nonce": "b64", "ct": "b64" }
  ],
  "keyCheck": "b64"
}
```
`keyCheck` = AES-GCM encryption of a constant under `HKDF(DEK, "rv/check/v1")`, used to give a clear "wrong passphrase" error.

### 5.3 Chunk object format (`RVC1`)
Each file is split into fixed **plaintext chunks of 8 MiB** (configurable 4–16 MiB; store the size per file). Each chunk is compressed independently (if compression applies), then encrypted independently. This gives **random access**, which video seeking needs.

```
offset  size  field
0       4     magic "RVC1"
4       1     version = 1
5       1     flags (bit0: compressed, bit1: final chunk)
6       2     reserved = 0
8       4     chunk index (u32 BE)
12      4     total chunks (u32 BE)
16      4     plaintext length of this chunk before compression (u32 BE)
20      12    nonce (random 96-bit)
32      ...   AES-256-GCM ciphertext || 16-byte tag
AAD = bytes[0..32) of this header || fileId (16 bytes)
```
The AAD binding stops chunks being **swapped between files, reordered or truncated**. Decryption must verify index, total and the final flag.

Repo paths are **random and carry no meaning**: `c/<2 hex>/<32 hex random>` for chunks and `t/<2 hex>/<32 hex random>` for thumbnail packs. Commit messages are generic (`"rv: add 12 objects"`) and never contain file names. Known leakage (document it): object sizes, counts, timestamps of commits.

### 5.4 Thumbnail packs
To save API calls, thumbnails from one upload batch are **packed into a single object** (~up to 2 MB): a concatenation of `[nonce 12][ciphertext+tag]` records. Each record is encrypted with `K_thumb(fileId)` and `AAD = fileId || "thumb"|"preview"`. The manifest stores `{pack, offset, length}`.
- Thumbnail: longest side 400 px, WebP (JPEG fallback where WebP encoding isn't supported, e.g. some Safari versions), quality ~0.75.
- Preview: longest side 1600 px for images over 2 MB, so the lightbox opens quickly. The original loads on zoom or download.
- Video poster: a frame at min(1 s, 10% of duration).

---

## 6. Upload pipeline

### 6.1 Steps (per file, inside a Web Worker pool; pool size = clamp(hardwareConcurrency − 1, 1, 4))
1. **Classify** by magic bytes and MIME (`file-type` or a small sniffing table): image / video / audio / document / archive / other.
2. **Hash** the full file (SHA-256, incremental, hash-wasm) by streaming `File.slice()`. Never load a whole large file into memory. **Dedupe:** if an undeleted entry with the same hash exists, skip it and tell the user.
3. **Metadata:** EXIF capture date and dimensions (`exifr`), video duration and dimensions (via a `<video>` element on the main thread). HEIC/HEIF: decode for thumbnails with a libheif WASM build. The original bytes are always kept.
4. **Thumbnail and preview** (main thread or OffscreenCanvas where supported).
5. **Transform** (see §6.2) → **chunk** → **encrypt** → base64 → upload.
6. Memory budget: at most ~3 chunks in flight per file and at most ~4 files concurrently.

### 6.2 Compression policy (be honest in the UI about the savings)
| Content | Default action | Why |
|---|---|---|
| JPEG, PNG, WebP, AVIF, HEIC, GIF, MP4, MOV, WebM, MKV, MP3, AAC, ZIP, 7z, DOCX/XLSX/PPTX, most PDFs | **Store as-is** | Already compressed; general-purpose compressors save about 0–3% |
| Text, JSON, CSV, XML, SVG, logs, source code, BMP, TIFF, WAV, PSD, RAW (DNG/CR2/NEF etc.), SQL dumps | **zstd** per chunk (level ~9; ~19 for small files) | Often 30–80% smaller |
| Any chunk where compression saves < 5% | Store that chunk uncompressed (flag bit0 = 0) | Wasted CPU on decode otherwise |
| **"Space Saver" (opt-in, off by default)** | JPEG/PNG/HEIC → **AVIF** (`@jsquash/avif`, quality ~65) | Lossy, often 30–60% smaller. Show a clear warning that the original is replaced. Keep EXIF capture date in the manifest |
| Video | Store as-is in v1 | Browser transcoding is too slow for v1. v3 can add optional WebCodecs/ffmpeg.wasm re-encoding |

- **Compression always happens before encryption.**
- zstd: pick a **maintained** zstd WASM library and justify it in DECISIONS.md. If none is acceptable, fall back to native `CompressionStream('gzip')`. Record `transform.compression` per file in the manifest so algorithms can change later (algorithm agility).
- Show per-upload stats: original size, stored size, savings %.

### 6.3 GitHub write path (per shard, per batch)
1. `POST /repos/{o}/{r}/git/blobs` `{content: base64, encoding: "base64"}` for each chunk and pack. Parallelism 3–4. Keep the returned blob SHA.
2. `GET /repos/{o}/{r}/git/ref/heads/main` → head commit → tree SHA (cache this).
3. `POST /git/trees` `{base_tree, tree:[{path, mode:"100644", type:"blob", sha}]}`.
4. `POST /git/commits` `{message:"rv: add N objects", tree, parents:[head]}`.
5. `PATCH /git/refs/heads/main` `{sha, force:false}`. On 422 (not fast-forward): refetch head, rebuild the tree on the new base and retry (max 5, with jittered backoff).
6. **Only after the data commit succeeds** update the manifest (§7). A crash in between leaves orphaned data, never a manifest entry that points at missing data. The `fsck` tool (§9) finds orphans.

Batching: commit when 20 files are done, 64 MiB is pending, or 30 s have passed, whichever comes first. Manifest updates are batched the same way.

### 6.4 Rate limits and resilience
- Use **@octokit/core** + **@octokit/plugin-throttling** + **@octokit/plugin-retry**. Also add an internal budget for **content-creating requests: ≤ 70/min and ≤ 450/hour** (GitHub documents 80/min and 500/hour; keep headroom). Respect `retry-after`, `x-ratelimit-remaining` and `x-ratelimit-reset`, and use exponential backoff with jitter on 403/429/5xx.
- Show remaining API budget and the upload ETA in the UI. If the hourly content budget would be exceeded, pause the queue with a clear message and resume automatically.
- **Resumable uploads:** persist the job state (file fingerprint = name + size + lastModified + SHA-256, completed chunk SHAs, target shard) in IndexedDB. After a reload the user re-selects the files (or Chromium can use stored File System Access handles), and completed chunks are skipped. Blobs only become durable once committed, so resume from the last committed chunk if unsure.
- Max file size: 4 GiB by default (configurable). Reject with a clear message above that.

---

## 7. Manifest (encrypted, partitioned, mergeable)

Stored in `repovault-index`. All files under `manifest/` are encrypted with `K_manifest` (same RVC1-style envelope, single chunk, AAD = path).

```
manifest/root.enc              # small: shards, partitions, albums, settings
manifest/files/2026-12.enc     # partition by upload month: { files: { [fileId]: FileEntry } }
```

```ts
type Root = {
  version: 1; rev: number; updatedAt: string;
  shards: { id: string; repo: string; createdAt: string; bytesUsed: number; sealed: boolean }[];
  partitions: { key: string /* YYYY-MM */; path: string; blobSha: string; count: number; bytes: number }[];
  albums: { id: string; name: string; createdAt: string; updatedAt: string; deletedAt?: string; coverFileId?: string }[];
  settings: { chunkSize: number; shardCapBytes: number; spaceSaver: boolean };
};
type FileEntry = {
  id: string /* 128-bit random, hex */; name: string; mime: string; kind: 'image'|'video'|'audio'|'document'|'other';
  size: number; sha256: string; capturedAt?: string; uploadedAt: string; updatedAt: string;
  width?: number; height?: number; durationSec?: number;
  albumIds: string[]; favorite: boolean; deletedAt?: string /* trash */; purgedAt?: string /* tombstone */;
  transform: { compression: 'none'|'zstd'|'gzip'; level?: number; lossy?: { from: string; to: string; quality: number } };
  chunkSize: number;
  chunks: { i: number; shard: string; path: string; blobSha: string; encSize: number; plainSize: number; compressed: boolean }[];
  thumb?: { shard: string; pack: string; packSha: string; offset: number; length: number };
  preview?: { shard: string; pack: string; packSha: string; offset: number; length: number };
};
```

- **Incremental sync:** cache encrypted partitions in IndexedDB keyed by blob SHA. On unlock, fetch `root.enc` and only re-download partitions whose `blobSha` changed. Target: unlock with 5,000 files in < 3 s with a warm cache.
- **Concurrency (multiple tabs/devices):** optimistic. Commit with `force:false`. On conflict, refetch and **merge**: union by id, latest `updatedAt` wins per entry, tombstones (`purgedAt`) win if newer, shards merge by id with max `bytesUsed`. The merge must be commutative, associative and idempotent. Property-test it with **fast-check**.
- Download path: `GET /repos/{o}/{r}/git/blobs/{sha}` with `Accept: application/vnd.github.raw+json` for raw bytes (verify that the raw media type works with CORS; fall back to JSON + base64).

---

## 8. Multi-vault sharding

- `repovault-index` holds `vault.json` and the manifest only (small, rarely large).
- Data shards: `repovault-data-0001`, `-0002`, …
- **Shard cap:** default **800 MiB** of encrypted bytes (GitHub recommends repos stay under 1 GB and strongly under 5 GB). Configurable from 500 MiB to 4 GiB with a warning above 1 GiB.
- Chunks of one large file **may span shards** (each chunk records its shard).
- Before a batch: if `bytesUsed + pending > cap`, **seal** the shard and create the next one (private, `auto_init: true`, README). Reconcile `bytesUsed` occasionally with `GET /repos/{o}/{r}` `.size` (KB, updated lazily by GitHub).
- **Usage dashboard:** per-shard bars, total stored, savings from compression, and a plain-language note on GitHub's limits and acceptable-use policy (bandwidth abuse can get repos removed).
- **Deletes:** trash → after 30 days (or "Empty trash") remove the paths from the shard tree in a commit and set `purgedAt`. Space isn't reclaimed because of git history, so add **"Reclaim space"** for a shard: create a parentless commit of the current tree and force-update `main`. Warn that GitHub's garbage collection timing isn't controllable. Deleting a whole repo needs permissions the app shouldn't have, so link the user to the repo's settings page instead.

---

## 9. Read and view path

- **Gallery:** virtualized grid (TanStack Virtual) grouped by capture month, filters (all, photos, videos, documents, favorites, album), search by name (in-memory index over decrypted names). Thumbnails come from packs: fetch a pack once, cache it encrypted in IndexedDB (LRU, default 500 MB cap, configurable), decrypt on demand into `blob:` URLs, and revoke URLs when they scroll out of view.
- **Image viewer:** lightbox with pinch-zoom and swipe (`yet-another-react-lightbox` or similar). Show the preview first, load the original on zoom. Show EXIF info.
- **Video streaming:** a **Service Worker** route `/stream/<fileId>`:
  - Handle `Range` requests: map byte ranges to chunk indices (`floor(offset / chunkSize)`), fetch the encrypted chunks (cache-first), decrypt, slice and respond **206** with the correct `Content-Range` / `Content-Length` / `Content-Type`.
  - Keys reach the SW by `postMessage` on unlock. If the SW was restarted and lost them, it asks the controlling client over a `MessageChannel`. If it's locked, return 401 and the UI shows unlock.
  - Prefetch the next chunk. Formats the browser can't play natively (e.g. HEVC on some browsers) → offer download.
  - Use `vite-plugin-pwa` in **injectManifest** mode so the custom SW and precaching live together.
- **Other files:** stream-decrypt to a download (File System Access API where available, otherwise a blob).
- **Export all:** stream a decrypted zip (`client-zip`) through the File System Access API or a download stream. Include a `manifest.json` with names, dates and albums.
- **`fsck` (Settings → Advanced):** verify that every manifest chunk exists in its shard tree. Report orphans (in the tree but not in the manifest) and offer cleanup.

---

## 10. Tech stack

| Layer | Choice | Notes |
|---|---|---|
| Monorepo | **pnpm workspaces** | `apps/web`, `apps/worker`, `packages/core`, `packages/github`, `tools/decrypt-py` |
| Frontend | **Vite + React 19 + TypeScript** | React Router, **TanStack Query** (server state), **Zustand** (vault/session state) |
| UI | **Tailwind CSS + shadcn/ui (Radix)** | `lucide-react` icons, dark mode, accessible components |
| Workers | **Comlink** | Typed Web Worker pool |
| Crypto | **WebCrypto** (AES-GCM, HKDF, random) + **hash-wasm** (Argon2id, incremental SHA-256) | No custom primitives |
| Compression | zstd WASM (justify choice) / native `CompressionStream` fallback; `@jsquash/avif`, `@jsquash/webp` | Lazy-loaded chunks |
| Media | `exifr`, libheif WASM (HEIC), `mp4box.js` (optional, metadata) | Lazy-loaded |
| GitHub | `@octokit/core` + `plugin-throttling` + `plugin-retry` | Thin typed wrapper in `packages/github` |
| Local storage | `idb` (IndexedDB) | Caches, jobs, settings |
| PWA | `vite-plugin-pwa` (injectManifest) | Custom SW for streaming |
| Backend | **Cloudflare Worker + Hono**, Wrangler | Static assets + `/api/auth/*` only |
| Testing | **Vitest**, **fast-check**, **MSW** (mock GitHub), **Playwright** (e2e) | Plus a Python cross-compat test |
| Quality | ESLint (typescript-eslint), Prettier, `tsc --noEmit` | Husky + lint-staged optional |
| CI | GitHub Actions | typecheck, lint, unit, e2e (mock GitHub), Python cross-compat, build. Deploy job is manual-approval only |
| Python tool | `tools/decrypt-py`: `cryptography`, `argon2-cffi` | Decrypts a cloned vault offline (§12, Phase 6) |

### Folder layout
```
repovault/
├─ apps/
│  ├─ web/            # React SPA, workers, service worker
│  └─ worker/         # Hono auth BFF + static assets binding (wrangler.toml / wrangler.jsonc)
├─ packages/
│  ├─ core/           # pure TS: crypto, RVC1 codec, chunking, manifest types/merge, policies (no DOM)
│  └─ github/         # GitHub client, git-data commit helper, shard manager, rate budget
├─ tools/decrypt-py/  # reference offline decryptor + tests
├─ docs/
│  ├─ FORMAT.md       # byte-level format spec (§5) — the contract
│  ├─ SECURITY.md     # threat model (below)
│  ├─ DECISIONS.md    # ADR-lite log
│  └─ SETUP.md        # manual setup steps for GitHub App + Cloudflare
└─ README.md          # pitch, screenshots, architecture (Mermaid), quick start
```

### Security hardening (web)
- Strict CSP: `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://api.github.com; img-src 'self' blob: data: https://avatars.githubusercontent.com; media-src 'self' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`. Adjust only with justification.
- Also: `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Permissions-Policy` minimal. No third-party scripts, fonts or analytics.
- `docs/SECURITY.md` threat model. **Protects against:** GitHub or repo compromise, token theft (data stays encrypted), passive observers. **Does not protect against:** a malicious update of the app's own code (the inherent web-app trust problem; mention self-hosting and reproducible builds as mitigations), a compromised device, weak passphrases, or metadata leakage (sizes, counts, timing). **Lost passphrase and lost recovery key = data unrecoverable.**

---

## 11. Manual steps (I'll do these; write exact click-by-click instructions in `docs/SETUP.md`)
1. Create a Cloudflare account, `wrangler login`.
2. Register the GitHub App with the settings in §4.1. Generate a client secret.
3. `wrangler secret put GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET / SESSION_COOKIE_KEY / APP_ORIGIN`. For local dev, create `.dev.vars` (gitignored) and provide `.dev.vars.example`.
4. Local dev: `pnpm dev` runs Vite (5173) with `/api` proxied to `wrangler dev` (8787). Document a single command that starts both.

---

## 12. Phases and acceptance criteria

### Phase 0 — Verify and scaffold
- Check these against **current official docs** and record the results in DECISIONS.md with links:
  1. The GitHub App "Repository creation" permission: where it lives, the install-with-select-repos behavior, and auto-access to created repos (run the §4.1 spike as a script under `scripts/spikes/`).
  2. Whether GitHub supports PKCE for GitHub App user authorization.
  3. CORS for `api.github.com` with `Accept: application/vnd.github.raw+json` on git blobs.
  4. GitHub file and repo size guidance, and secondary rate limits.
  5. Cloudflare Workers static assets vs Pages for this setup, and free-tier limits.
  6. The current token revocation endpoint.
  7. Which zstd WASM library is maintained.
- Scaffold the monorepo, tooling, CI (no deploy), and an empty app that builds and passes lint/tests.
- ✅ Done when: DECISIONS.md is filled in, the spike result is documented, `pnpm build && pnpm test` passes in CI.

### Phase 1 — Core crypto and format (`packages/core`)
- Key hierarchy, Argon2id calibration, wrap/unwrap, RVC1 encode/decode, chunker, compression policy, manifest types and merge.
- Tests: round-trips; **tamper tests** (flip any byte → fail; swap chunks between files → fail; reorder → fail; drop the final chunk → fail; wrong passphrase → clean error); merge property tests; fixed test vectors committed to `packages/core/test/vectors/`.
- Write `docs/FORMAT.md`.
- ✅ Done when: 95%+ line coverage on `packages/core` and all tamper tests pass.

### Phase 2 — Auth and vault setup
- Worker BFF routes, login UI, setup wizard, unlock, auto-lock, repo creation, README in repos, `vault.json`, empty manifest.
- ✅ Done when: a fresh GitHub account can sign in, create a vault, see two private repos, lock/unlock, log out, and log in on a second browser and unlock. No tokens appear in URLs, localStorage or the JS bundle (add a test that greps the build output).

### Phase 3 — Upload and gallery (images first)
- Worker pool pipeline, git-data commit helper, batching, rate budget, thumbnail packs, manifest updates and merge-on-conflict, gallery, lightbox, trash, favorites, albums, dedupe, upload panel with progress/pause/resume/cancel and savings stats.
- ✅ Done when: 500 mixed photos (including HEIC and PNG) upload, survive a mid-upload reload (resume), show in the gallery in < 2 s on a warm cache, and two tabs uploading at once both end up in the manifest.

### Phase 4 — Large files, video streaming, sharding
- Chunking for multi-GB files, Service Worker streaming with seeking, shard rollover, usage dashboard, Reclaim space, fsck, decrypted export (zip).
- ✅ Done when: a 1.5 GB MP4 uploads with flat memory use, plays with seeking in Chrome, Firefox and Safari, and a test with the shard cap set to 50 MiB rolls over correctly with a file spanning two shards.

### Phase 5 — Compression and Space Saver
- zstd for compressible types, the skip-if-under-5% rule, AVIF Space Saver (opt-in) with the warning, stats.
- ✅ Done when: a CSV/JSON/TIFF corpus shows real savings in the UI, JPEG/MP4 shows ~0% honestly, and Space Saver output opens in all three browsers.

### Phase 6 — Trust, polish, ship
- `tools/decrypt-py`: CLI `decrypt.py --vault <path-to-cloned-index> --data <dirs...> --out <dir>` that reads `vault.json`, asks for the passphrase or recovery key, and restores all files with names. A CI job encrypts fixtures in TS and decrypts them in Python (cross-compatibility proof).
- PWA install, mobile layout, accessibility pass (axe in Playwright), empty states, error states, an onboarding explainer, a "How your data is protected" page.
- README with screenshots/GIF, a Mermaid architecture diagram, threat model summary, limits, and a roadmap (sharing via X25519 key wrapping, optional video transcoding, lossless JPEG→JXL).
- Production deploy **after my approval**.
- ✅ Done when: Lighthouse PWA/accessibility ≥ 90, Python decryptor CI is green, and the deployment works on the workers.dev domain.

---

## 13. Performance budgets
- Main bundle ≤ 250 KB gzipped. WASM codecs and HEIC/AVIF are lazy-loaded.
- Argon2id unlock ≈ 0.5–1.5 s on a mid-range phone.
- Encryption/compression are O(n) in file size. Memory is O(chunk size × in-flight chunks), never O(file size).
- Gallery: 10k items scroll at 60 fps (virtualized). Thumbnails decode lazily.
- API efficiency: a 500-photo gallery load should take on the order of 10–30 GitHub requests, not 500 (thumbnail packs plus cached partitions).

## 14. UX copy rules
- Always distinguish **"GitHub login"** (who you are) from **"Vault passphrase"** (what decrypts your files).
- Be explicit that there is **no password reset**: the recovery key is the only backup.
- State compression savings honestly, including "0% — already compressed".
- Show GitHub-limit and acceptable-use guidance on the usage page without fear-mongering.
