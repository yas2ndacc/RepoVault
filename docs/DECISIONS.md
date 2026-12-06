# Decisions log (ADR-lite)

Each entry: **Context → Decision → Consequences**. Phase 0 entries record the SPEC assumptions
checked against official docs on **2026-12-06**. Status tags: **Verified** (docs +/or a live
check), **Pending spike** (needs the §4.1 spike with a real GitHub App, see `docs/SETUP.md`).

---

## ADR-001 — GitHub App with the "Repository creation" permission

**Status:** Verified (docs + spike, ADR-009) · zero-repo "select repositories" install still untested.

**Context.** SPEC §4.1 wants a GitHub App that can create the user's private vault repos without
the broad `Administration` permission, and that automatically gets access to the repos it creates.

**Findings.**

- The permission exists. API name `repository_creation:write`, a fine-grained _repository_
  permission available to GitHub Apps and fine-grained PATs: "Allows the caller to create a
  repository in the account where it's granted… When the repository is created, the app or user
  that created it will be given access to it."
  ([changelog 2026-10-13](https://github.blog/changelog/2026-10-13-github-app-improvements-for-least-privilege-and-management/))
- Docs: "If your app only needs 'Administration' permission to create repositories, request the
  'Repository creation' permission instead… Your app is automatically given access to
  repositories it creates."
  ([Choosing permissions for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app))
- It is a _sensitive_ permission. For **organizations** an org owner must approve or install the app.
  That doesn't matter for v1, which targets personal accounts.
- A user access token can only do what **both** the user and the app may do
  ([user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)).
  So `POST /user/repos` with a user token needs this permission on the user's installation.
- The docs **don't say**: (a) whether installing with "Only select repositories" and zero repos
  is allowed; (b) whether a repo created with a _user_ token is added to a "select repositories"
  installation immediately. `scripts/spikes/github-app-repo-creation.ts` checks both
  (`created repo auto-added to installation`, `selectedReposBefore/After`).

**Decision.** Primary auth is a GitHub App with Contents R/W, Metadata R and Repository creation.
`AuthProvider` stays an interface, so the SPEC fallback (an OAuth App with `repo` scope plus a
disclosure) can be added if the spike fails.

**Consequences.** Phase 2 is blocked on the spike result. If zero-repo installs are refused,
SETUP/onboarding must tell users to pick "All repositories" or one throwaway repo. Record that here.

---

## ADR-002 — PKCE: use S256 on the authorize flow

**Status:** Verified (docs + spike, ADR-009).

**Findings.** GitHub supports PKCE for GitHub App user authorization (recommended, not required)
([changelog 2025-07-14](https://github.blog/changelog/2025-07-14-pkce-support-for-oauth-and-github-app-authentication/)).
`code_challenge` is a 43-char S256 hash. `code_challenge_method` must be `S256` ("plain" is not
supported). `code_verifier` is required at exchange if a challenge was sent
([docs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)).
Same page: `expires_in` is always `28800` (8 h) and `refresh_token_expires_in` is always
`15897600` (6 months). GitHub Apps use "short-lived, rotating tokens" (changelog 2026-10-13). The
spike checks that a reused refresh token is rejected.

**Decision.** `/api/auth/login` sends `state` and a PKCE S256 challenge. Both are kept in a
short-lived `__Host-rv_oauth` cookie that is AES-GCM encrypted with `SESSION_COOKIE_KEY`.

**Install-time flow caveat.** With "Request user authorization during installation" on, the docs
redirect after install with a `code`, but they don't mention `state` or PKCE for that hop. The
callback will **never exchange a code it cannot bind to our `state`**. Instead, a callback with
`setup_action=install` and no matching state 302s to `/api/auth/login`. Because the user has just
authorized, GitHub returns immediately with a fresh, state-bound code. That costs one extra
redirect and avoids login CSRF. The spike reports `state round-trips through redirect` for the
install flow, so we know if this ever becomes unnecessary.

---

## ADR-003 — Token revocation endpoint

**Status:** Verified (docs + spike, ADR-009).

`DELETE /applications/{client_id}/token`, body `{ "access_token": "…" }`, **Basic auth**
`client_id:client_secret` (no Bearer header). Returns 204. It applies to "a GitHub application
with an OAuth authorization" (`ghu_` tokens). `DELETE /applications/{client_id}/grant` revokes
the whole grant
([OAuth authorizations REST](https://docs.github.com/en/rest/apps/oauth-applications)).

**Decision.** Logout revokes the **token** (not the grant), so other devices stay signed in. A
"Sign out everywhere" option that revokes the grant can come later.

---

## ADR-004 — Browser → api.github.com directly (CORS, raw blobs)

**Status:** Verified (docs + live check).

- Docs: "The REST API supports CORS for AJAX requests from any origin"
  ([CORS docs](https://docs.github.com/en/rest/using-the-rest-api/using-cors-and-jsonp-to-make-cross-origin-requests)).
- **Live preflight, 2026-12-06** (`OPTIONS` with `Origin: https://example.workers.dev`,
  requesting `authorization, x-github-api-version, accept`): `204`, `access-control-allow-origin: *`,
  allow-headers include `Authorization, Content-Type, X-GitHub-Api-Version, If-None-Match`.
  Methods: `GET, POST, PATCH, PUT, DELETE`. Max-age 86400. Exposed headers include `ETag`,
  `Retry-After` and `X-RateLimit-{Limit,Remaining,Used,Resource,Reset}`, which is all the
  throttling logic needs.
- **Live raw blob GET** with `Accept: application/vnd.github.raw+json` and an `Origin` header:
  `200`, raw bytes, `access-control-allow-origin: *`. (Public repo. Private-repo access with a
  Bearer token is covered by the spike check `GET git/blobs raw media type returns exact bytes`.)
- [Blobs API](https://docs.github.com/en/rest/git/blobs): `GET` supports the raw media type for
  blobs **up to 100 MB**. `POST` takes `base64` content and states no limit.

**Decision.** File bytes go browser ↔ api.github.com. The Worker never proxies data.
Max chunk/object size stays well below 100 MB (format decision in Phase 1, FORMAT.md).

---

## ADR-005 — GitHub size guidance and secondary rate limits

**Status:** Verified in docs.

- Files: Git warns above **50 MiB** and GitHub **blocks files above 100 MiB**. Repos: "ideally less
  than 1 GB, and less than 5 GB is strongly recommended"
  ([About large files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)).
- Secondary limits: no more than **80 content-generating requests/minute** and **500/hour**.
  Some endpoints are lower. The limits include web-UI actions. Most POST/PATCH/PUT/DELETE requests
  cost 5 points and GETs cost 1. You can't query your secondary-limit status. Honour `retry-after`,
  otherwise wait until `x-ratelimit-reset` or ≥ 1 min with exponential backoff. Hammering while
  limited "may result in the banning of your integration." Limits "are subject to change without
  notice"
  ([Rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).

**Decision.** Keep the internal budget at **≤ 70/min, ≤ 450/hour** for content creation
(`CONTENT_CREATION_BUDGET` in `packages/github`). Pause the queue rather than retry into a limit.
This confirms the SPEC sizes. 8 MiB chunks (max 16 MiB) sit far below the 50 MiB warning and the
100 MB raw-GET limit. The default shard cap of 800 MiB stays under the 1 GB recommendation.
Thumbnail packs are ~2 MB. Batching (20 files / 64 MiB / 30 s per commit) keeps a 500-photo upload
at roughly 500 blob POSTs plus a few tree/commit/ref calls. That fits ~1 hour of the hourly budget,
so the UI must show the ETA and the pause state (SPEC §6.4).

---

## ADR-006 — Cloudflare Workers Static Assets (not Pages)

**Status:** Verified in docs.

- Static asset requests are "free and unlimited", with no storage cost
  ([billing & limitations](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)).
- Free plan ([limits](https://developers.cloudflare.com/workers/platform/limits/)):
  **100,000 Worker requests/day** (reset 00:00 UTC, error 1027 over the limit), **10 ms CPU per
  request**, 50 subrequests per request, 128 MB memory, 64 MiB Worker size, 20,000 assets per
  version, 25 MiB per asset.
- Caveat: paths in `run_worker_first` always invoke the Worker. Over the free quota they return
  **429** instead of falling back to assets.

**Decision.** Use Workers with Static Assets (Cloudflare's recommended path for new projects).
`run_worker_first: ["/api/*"]`, so only auth calls count against the quota and the SPA keeps
loading even if the quota runs out. `not_found_handling: single-page-application`.
Security headers for static responses live in `apps/web/public/_headers`. `/api/*` sets its own.

**Consequences.** The auth routes must stay I/O-bound (one AES-GCM op plus one GitHub fetch), well
under 10 ms CPU. No KV or D1.

---

## ADR-007 — zstd WASM library: `@bokuweb/zstd-wasm` (decision for Phase 5)

**Status:** Verified via the npm registry, 2026-12-06.

| Package                | Latest / date       | Compress | Notes                                                           |
| ---------------------- | ------------------- | -------- | --------------------------------------------------------------- |
| `@bokuweb/zstd-wasm`   | 0.0.28 / 2026-12-06 | ✅       | MIT, **zero deps**, browser + Node + Deno, compression levels   |
| `@cloudpss/zstd`       | 0.3.24 / 2026-12-04 | ✅       | MIT, active, but pulls `node-addon-api`/`node-gyp-build`/worker |
| `@oneidentity/zstd-js` | 1.0.3               | ✅       | non-SPDX license, 67 MB unpacked                                |
| `@foxglove/wasm-zstd`  | 1.0.1 / 2023-02     | ✅       | unmaintained                                                    |
| `fzstd`                | 0.1.1 / 2024-03     | ❌       | decompress only                                                 |

**Decision.** Use `@bokuweb/zstd-wasm`: maintained, zero dependencies, upstream libzstd, both
directions. Lazy-load it in the worker pool. **Pin an exact version** and don't adopt a release
less than 7 days old: 0.0.28 was published the day of this check, so re-check before Phase 5.
Fallback: native `CompressionStream('gzip')`. The manifest records `transform.compression` per
file (algorithm agility). The Python decryptor can use the stdlib `compression.zstd` (Python
3.14+) or the `zstandard` package.

---

## ADR-008 — Toolchain baseline

Node ≥ 22.12 (`.nvmrc`), pnpm 10 workspaces, TypeScript 6 `strict` plus
`noUncheckedIndexedAccess`/`exactOptionalPropertyTypes`, ESLint `typescript-eslint` strict,
Prettier, Vitest projects. pnpm only runs install scripts for allow-listed packages
(`esbuild`, `workerd`). That reduces supply-chain exposure.

---

## ADR-009 — Phase 0 spike results (2026-12-06)

**Status:** Verified live. Both flows ran against a dev GitHub App on a test account.
Raw reports are in `scripts/spikes/out/` (gitignored). 19/20 checks passed in each run. The
only "failure" was the over-strict refresh-lifetime assertion, which is now fixed.

| Check                                                               | Install flow                                                | Authorize flow (PKCE)     |
| ------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------- |
| `state` round-trips                                                 | ✅ (with `code`, `installation_id`, `setup_action=install`) | ✅ (with `code`, `iss`)   |
| Code exchange, `ghu_` bearer token, `expires_in=28800`              | ✅                                                          | ✅ (with `code_verifier`) |
| `refresh_token_expires_in`                                          | **15724800 (182 d)**, docs say 15897600                     | same                      |
| `POST /user/repos` private + `auto_init` with the user token        | ✅ 201                                                      | ✅ 201                    |
| blobs → trees → commits → ref `force:false` with the same token     | ✅                                                          | ✅                        |
| Non-fast-forward ref update                                         | 422 ✅                                                      | 422 ✅                    |
| Raw blob GET (`vnd.github.raw+json`) on a private repo              | exact bytes ✅                                              | ✅                        |
| Created repo appears in the installation's repo list                | ✅                                                          | ✅                        |
| Refresh grant issues a new refresh token; reusing the old one fails | ✅ `bad_refresh_token`                                      | ✅                        |
| Old **access** token after a refresh                                | **401**                                                     | **401**                   |
| `DELETE /applications/{client_id}/token` → revoked token is 401     | ✅ 204 → 401                                                | ✅                        |

**Decisions / consequences**

1. **GitHub App is confirmed as the primary auth.** The OAuth-App fallback isn't needed. Keep the
   `AuthProvider` interface anyway.
2. **`state` survives the install redirect.** ADR-002's restart-on-missing-state stays as a
   defensive path. The normal install callback can be accepted directly once `state` matches.
   PKCE is only sent on `/login/oauth/authorize`. The install URL has no PKCE parameters, so an
   install-originated code is exchanged without a verifier, bound only by `state`.
3. **Don't hardcode token lifetimes.** Store `expires_at`/`refresh_expires_at` from the returned
   `expires_in`/`refresh_token_expires_in`.
4. **A refresh invalidates the previous access token immediately, and refresh tokens are
   single-use.** Phase 2 must therefore:
   - serialize refresh in the SPA (one in-flight `/api/auth/token` per tab, with a `BroadcastChannel`
     / Web Locks `navigator.locks` lock across tabs);
   - on `bad_refresh_token` at the Worker, answer `409 retry`. The browser retries once with
     whatever cookie it holds now (another tab may have rotated it). Only after that, treat the
     session as expired;
   - on any GitHub 401, fetch a fresh token once before failing the request.
5. **Still open (doesn't block Phase 1):** the test install used **"All repositories"**
   (`repository_selection: all`), so the zero-repo "Only select repositories" path is unverified.
   Re-run the install flow with _Only select repositories_ before Phase 2 onboarding copy is written.
6. **Least-privilege drift:** the dev app also had **Actions: write**. The spec doesn't need it,
   so remove it in the app's settings (Permissions → Actions → No access).

---

## ADR-010 — Phase 1 format details not fixed by the SPEC

**Status:** Decided in Phase 1. Recorded in FORMAT.md, which is frozen after Phase 2.

1. **Sticky tombstones.** SPEC §7 says "tombstones win if newer". We make a purged entry win over
   _any_ live version. Reason: purging removes the chunks from the shard tree, so a stale device
   that later toggles "favorite" would otherwise resurrect an entry pointing at missing data. It's
   still a join, so the merge laws hold (fast-check, 500 runs each).
2. **Wrap AAD** `rv/wrap/v1:<slot>` binds each wrapped DEK to its slot. **keyCheck** stores
   `nonce || ct`, which tells a wrong secret apart from a tampered `vault.json`.
3. **KDF bounds on read:** floor m=64 MiB, t=3 (SPEC). Ceiling m=1 GiB, t=64, p=4, so a hostile
   `vault.json` can't freeze the tab. Calibration raises only `t` (memory stays at 64 MiB, which is
   safe on phones), up to t=12.
4. **Passphrase NFC normalization** for cross-OS consistency.
5. **Recovery key** = base32 (A–Z, 2–7). It has no ambiguous `0/1/8/9`, and the look-alikes are
   mapped on input.
6. **Manifest objects** use gzip (not zstd), so they need no WASM and the Python stdlib can read
   them. File chunks keep per-file algorithm agility (`transform.compression`).
7. **Empty files** are one empty final chunk, so truncation detection always has a final chunk to
   check.
8. **Python cross-check:** the committed vectors were decoded by an independent script (Python
   `cryptography` + `argon2-cffi`) written from FORMAT.md alone. Everything matched, which proves
   the doc is complete ahead of the Phase 6 decryptor.
9. **Dependencies:** `hash-wasm` 4.13.0 (Argon2id) and `fast-check` 4.10.3 (dev), pinned exactly.
   Both releases were > 7 days old when added.

---

## ADR-011 — Phase 2: auth BFF, sessions and vault setup

**Status:** Implemented in Phase 2. The narrow-install spike re-run on 2026-12-06 (_Only select
repositories_) passed 20/20: `repository_selection: selected`, and the repo the app created was
added to the installation automatically (1 → 2). Zero-repo selection wasn't used (one repo was
picked), so onboarding says "pick any small repo if GitHub insists".

1. **Two sealed `__Host-` cookies, no server state.** `rv_oauth` (state + PKCE verifier,
   10 min, `SameSite=Lax` so it survives the top-level return from github.com) and `rv_session`
   (tokens + login, `SameSite=Strict`, HttpOnly, Max-Age = refresh-token lifetime). Both are
   AES-256-GCM with `SESSION_COOKIE_KEY`. The AAD is the cookie's purpose, so one can't be replayed
   as the other.
2. **Separate `/api/auth/install`.** Plain authorize doesn't install the app, so the SPA checks
   `GET /user/installations` (a user token only sees its own app's installations) and offers an
   install link. The install URL carries our `state`. Install callbacks have no PKCE (GitHub doesn't
   support it there, see ADR-009), so they're bound by `state` only. An install started on
   github.com without our state restarts `/login` instead of exchanging an unbound code.
3. **Redirect URI** = `${APP_ORIGIN}/api/auth/callback`. In dev that's `localhost:5173` through
   the Vite proxy, so cookies and Origin checks behave exactly as in prod (single origin).
4. **`POST /api/auth/token`** requires `Origin == APP_ORIGIN` and `X-RV-CSRF: 1`. It refreshes
   below 5 min remaining. `bad_refresh_token` → **409 retry** with the cookie untouched (another tab
   rotated it). GitHub 5xx or a network error → 503, keeping the session. Other errors → 401 and the
   cookie is cleared.
5. **SPA token handling:** memory only (`Session`). Cross-tab serialization with `navigator.locks`.
   The Octokit request hook asks for a fresh token once on any 401 and retries.
6. **Setup ordering:** keys and the recovery key are generated locally first. Nothing reaches
   GitHub until the recovery key is saved (see ADR-012 §1). Repos are created idempotently. `vault.json` is
   written **last** in one commit with `README.md` + `manifest/root.enc`, so its presence means
   "setup complete". A retry that finds our own `vault.json` (same `keyCheck`) counts as success; a
   different one → `AlreadySetUpError` → unlock screen.
7. **"Repo exists but invisible"** (select-repos install not covering it) shows up as a 422 "name
   already exists" on create. That becomes `NoAccessError` → a "Grant RepoVault access" screen.
8. **Argon2id runs in a Web Worker.** The non-extractable DEK returns by structured clone. Raw key
   bytes never leave the worker.
9. **Local settings** (repo prefix, auto-lock minutes) live in `localStorage`. They're non-secret,
   and a test enforces that no other module touches web storage or `document.cookie`.
10. **Build guard:** `pnpm build` ends with `scripts/check-bundle.ts`. It fails on GitHub
    token patterns, secret env names, a 40-hex `client_secret` value, or any value from the local
    `.dev.vars`. (Octokit's own `client_secret=[REDACTED]` redaction code is expected.)
11. **Dependencies added (exact pins, ≥ 7 days old):** react-router 8.5.3, zustand 5.1.0,
    lucide-react 1.84.0, @zxcvbn-ts/{core 4.3.0, language-common 4.2.0, language-en 4.1.2}
    (lazy-loaded), @octokit/core 7.0.8, plugin-throttling 11.0.5, plugin-retry 8.1.1. Main bundle:
    **113 KB gzip** (budget 250 KB). The zxcvbn dictionaries (~850 KB gzip) load only on the setup
    passphrase step.
12. **Known gap:** two devices running setup at the same moment can race between the
    `vault.json` check and the commit. The window is seconds and a human is in the loop. A guarded
    ref update would close it if it ever matters.

## ADR-012 — Phase 3: upload pipeline, manifest commits and gallery

1. **Recovery-key retype step removed (deviation from SPEC §4.3, at the user's request).** The
   "type characters N and M" check felt unintuitive. The wizard is now intro → passphrase →
   recovery key → create. The create button is still disabled until the key has been
   **downloaded or copied**, and the page says plainly that it is the only way back in.
2. **Manifest store.** It holds the decrypted root and partitions in memory while the vault is unlocked.
   Edits apply to the local view at once and are batched into one commit per flush. Every commit
   is built on the current head through `commitTree`. The build step reads the remote root at
   that head, merges any remote partition that changed (the core merge is a join with sticky
   tombstones), applies our entries, re-seals only the partitions it touched, and applies root
   edits (shard `bytesUsed`, albums) as **functions over the merged root**. A counter therefore
   adds once, even after a non-fast-forward retry. A failed commit leaves the edit visible and
   queued, and the next edit retries it. Two tabs uploading at once both end up in the manifest
   (tested against FakeGitHub with a forced race).
3. **LWW across clock skew.** Library edits set `updatedAt = max(now, previous + 1 ms)`, so an edit
   from a device whose clock is behind still wins over the version it edited. Wall-clock fields
   (`deletedAt`, `purgedAt`) keep the real time.
4. **Upload order (SPEC §6.3.6).** Per batch and shard, chunk blobs are created first, then one
   thumbnail pack. Next comes **one data-repo commit**, and only then the manifest edit. A crash
   leaves unreferenced objects (fsck, Phase 4) and never a dangling entry. The batch flushes at 20
   files, 64 MiB stored or 30 s, or when the queue drains.
5. **Concurrency:** 4 files and 3 chunks per file in flight. The worker pool has
   clamp(cores − 1, 1, 4) Comlink workers doing streaming SHA-256 (hash-wasm, 4 MiB slices), EXIF
   (exifr lite), thumbnails and chunk encryption. Writes go through the per-tab `RateBudget`
   (70/min, 450/h). Its waits show in the upload panel. **The budget is per tab, not shared
   across tabs.** Two tabs uploading at once could exceed it, and GitHub's own secondary limits
   plus the throttling plugin are the backstop.
6. **Resume is file-level.** IndexedDB keeps job records holding only
   `sha256(name‖size‖lastModified)`. After a reload the panel reports "N files didn't finish;
   select them again". Re-selected files that were already committed are skipped by content-hash
   dedupe. Chunk-level resume isn't worth the bookkeeping at 8 MiB chunks.
7. **Compression:** files chosen for compression use **gzip** until zstd lands in Phase 5. The
   policy still comes from `compressionPolicy`, the alg is recorded per file, and the ≥ 5 % rule
   is applied per chunk. The format already allows both.
8. **Thumbnails:** 400 px; a 1600 px preview only for images > 2 MB and > 1600 px. They're WebP
   via `OffscreenCanvas`, with JPEG where WebP encoding is missing (Safari), and use EXIF
   orientation. Video posters are taken on the main thread (they need `<video>`) at min(1 s, 10 %)
   and encoded in a worker. **HEIC:** only Safari decodes it natively. Elsewhere HEIC originals
   upload fine but get **no thumbnail** until a decoder (libheif-js, LGPL-3.0, ~1.4 MB WASM,
   lazy) is approved.
9. **Local cache:** IndexedDB `rv-<login>-<prefix>` holds **encrypted** partitions, packs and chunks
   keyed by blob SHA. It's an LRU capped at 500 MB, and objects over cap/4 aren't cached. Decrypted
   data exists only as in-memory `blob:` URLs: an LRU of 400 that is revoked on lock.
10. **Deletes:** trash sets `deletedAt`. Items older than 30 days are purged on unlock, best
    effort. A purge removes the chunk paths from the shard tree first, then writes a tombstone with
    the name and layout stripped. Space comes back only after "Reclaim space" (Phase 4, git
    history). Thumbnail packs are shared per batch and stay until then.
11. **Read path:** the lightbox shows the preview or thumbnail at once and the original on zoom.
    Small images without a preview load the original directly. Videos and audio decrypt
    whole-file into a `blob:` URL; streaming playback (MSE / Service Worker) is Phase 4.
12. **Dependencies added (exact pins):** idb 8.0.4, @tanstack/react-virtual 3.14.29, comlink 4.4.2,
    exifr 7.1.3 (lite build, worker only), hash-wasm 4.13.0 (already used by core). Main bundle:
    **141 KB gzip**; the media worker is a separate 74 KB chunk.
13. **Core fix:** `fromB64` validated with a repeated-group regex, which overflowed V8's stack on
    inputs of several MB. It surfaced when FakeGitHub decoded an 8 MiB blob upload; production reads
    blobs raw, but any large base64 read would have hit it. It's now a linear
    check, with a 12 MiB regression test.

## ADR-013 — Phases 4–6: streaming, sharding, compression, Space Saver, ship

1. **HEIC** (approved): libheif-js 1.23.5 (LGPL-3.0, used unmodified as a separate, lazily
   loaded module). It's the emscripten glue plus a 1.4 MB `.wasm` served as its own asset. In a
   module worker the glue can't fetch the wasm itself, so we pass `wasmBinary`. It's only used
   when `createImageBitmap` can't decode the file. Tested with a HEIC made by macOS `sips`.
2. **Shard rollover:** the uploader reserves bytes per in-flight file. When the open shard
   can't fit a file, a serialized step creates `data-(n+1)` (idempotent, README first), seals
   the old shard and adds the new one with a root edit. **A file never spans shards** (SPEC Phase
   4 mentions spanning): a file larger than the cap gets an empty shard to itself. Simpler
   bookkeeping, same space bounds.
3. **Streaming (deviation from SPEC §9):** the SW doesn't receive keys. It forwards chunk
   requests to the page, which decrypts them, so key material stays in one context and a locked
   vault can't stream. Responses are capped at 2 chunks per 206; browsers request the rest.
   Downloads use the same route with `Content-Disposition`, which gives flat memory in every
   browser that has a SW. Without a controlling SW (first load, private modes), it falls back
   to an in-memory blob.
4. **PWA:** vite-plugin-pwa 2.0.0 in injectManifest mode, workbox 7.4.1, and auto-update (the SW
   holds no state). Lazy codecs, wasm and password dictionaries are excluded from the precache.
   Generated padlock icons, including a maskable one.
5. **Reclaim space** = remove orphans, then `squashHistory` on every shard and the index: a
   parentless commit of the current tree, force-pushed after re-checking the head hasn't moved.
   GitHub's GC timing isn't controllable. Thumbnail packs whose files were all purged count as
   orphans.
6. **fsck** refreshes the manifest first (so another device's just-committed upload isn't
   called an orphan), lists each shard's tree recursively, and reports missing or mismatched
   references and unreferenced `c/` and `t/` objects. A truncated tree listing aborts with a clear
   error.
7. **Export:** client-zip 2.6.0 (MIT) streams a zip of decrypted chunks plus `manifest.json`.
   It's saved via `showSaveFilePicker` (flat memory) or a blob fallback.
8. **zstd:** `@bokuweb/zstd-wasm` **0.0.27** (published 2025-02; 0.0.28 was under 7 days old at
   the check). Core stays dependency-free through an injected `ZstdLib` (`makeZstdCodec`, level
   6). The app loads it lazily in the worker for writes and on the page for reads. gzip
   remains readable.
9. **Space Saver:** @jsquash/avif 2.1.1 (Apache-2.0), quality 65, speed 7. It's single-threaded,
   because there's no COEP, so no SharedArrayBuffer. It applies to JPEG/PNG/HEIC only, and only if
   the result saves ≥ 5%. The entry records `transform.lossy`; `sha256` stays the original's, so
   re-uploading the original is a duplicate (FORMAT §4 clarified, no format change). Opt-in with
   a confirm step and an explicit "originals are not kept" warning.
10. **Key rotation** runs in the Argon2id worker. `vault.json` is written with a `keyCheck` guard,
    so a stale tab can't overwrite a different vault.
11. **Python decryptor** (`tools/decrypt-py`, v1.0.0): an independent implementation of FORMAT v1
    with KDF bounds checks, structure checks (index/total/final), bounded decompression (gzip and
    zstd), and sha256 verification except for lossy entries. It writes `.part` files, then renames
    them. CI cross-compat: the app's own code builds a vault on FakeGitHub (zstd, 3 shards, empty
    file, Unicode names, trash, purge, albums, Space Saver), dumps it as clones, and pytest
    restores it with both the passphrase and the recovery key.
12. **Production:** `workers_dev: true`, `preview_urls: false` (the callback URL is fixed), cache
    headers (`sw.js` and `index.html` no-cache, `/assets/*` immutable), and HSTS. The Worker
    fails closed with the _names_ of missing secrets on `/api/auth/*`. `pnpm run deploy:prod` runs local
    checks plus `wrangler deploy`. `.github/workflows/deploy.yml` is manual (`workflow_dispatch`),
    gated by the `production` environment, and ends with a smoke test.
13. **Not done in v1:** Playwright e2e and axe/Lighthouse runs (no browser in this environment;
    covered by the manual acceptance list). There's also no pinch-zoom library in the lightbox
    (native zoom works).
14. **Bundle:** main 152 KB gzip (budget 250). Lazy: zxcvbn dictionaries, libheif (1.4 MB wasm),
    zstd, AVIF encoder, media worker.
