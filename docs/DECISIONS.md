# Decisions log (ADR-lite)

Each entry: **Context → Decision → Consequences**. Phase 0 entries record the SPEC assumptions
checked against official docs on **2026-12-06**. Status tags: **Verified** (docs +/or a live
check), **Pending spike** (needs the §4.1 spike with a real GitHub App, see `docs/SETUP.md`).

---

## ADR-001 — GitHub App with the "Repository creation" permission

**Status:** Verified in docs · **Pending spike** for the install-time behaviour.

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

**Status:** Verified in docs · **Pending spike** (live acceptance).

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

**Status:** Verified in docs · exercised by the spike.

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
