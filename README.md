# RepoVault

Zero-knowledge, end-to-end encrypted storage for photos, videos and files, kept in **private
GitHub repositories you own**. Sign in with GitHub, choose a vault passphrase, and RepoVault
encrypts, optionally compresses and chunks your files in the browser, then uploads them to its own
private repos. GitHub only ever stores ciphertext.

> **Status:** All six SPEC phases are implemented and tested (205 TS tests and 10 Python tests,
> including a TS→Python cross-compatibility check). Ready for the first production deploy:
> see [docs/SETUP.md §6](docs/SETUP.md#6-production-deploy-cloudflare--prod-github-app).

## Features

- **End-to-end encryption in the browser.** AES-256-GCM per 8 MiB chunk, Argon2id passphrase,
  a recovery key, and no password reset. Names, thumbnails and albums are encrypted too.
- **Your storage.** Private `repovault-index` and `repovault-data-NNNN` repos on your GitHub
  account. New data repos are created as they fill up, at about 800 MB each.
- **Photos and videos.** A month-grouped virtualized gallery, a lightbox that shows the preview
  first and the original on zoom, HEIC thumbnails (libheif), EXIF capture dates, and video
  posters. Videos stream with seeking through a Service Worker: the page decrypts each chunk on
  demand.
- **Uploads.** Drag and drop, a worker pool, batching, and a GitHub rate budget.
  Pause/resume/cancel, dedupe by content, and resume after a reload.
- **Space.** zstd for compressible files, kept only if it saves ≥ 5% (reported honestly), and
  an opt-in AVIF "Space Saver" (lossy, with a warning).
- **Library.** Favorites, albums, search, type filters, multi-select, and a trash with
  30-day purge.
- **Maintenance.** Storage dashboard, integrity check (fsck), leftover cleanup, "Reclaim space"
  (history compaction) and a streamed decrypted .zip export.
- **Security.** Change the passphrase or rotate the recovery key without re-encrypting files.
  Auto-lock. Strict CSP, no third-party scripts, and tokens never in storage or URLs.
- **No lock-in.** `tools/decrypt-py` restores a cloned vault offline (docs/FORMAT.md).
- **Installable PWA.**

## Limits

- Up to 4 GiB per file. Very large repos are split automatically.
- Video playback depends on the browser's codecs; unsupported files can be downloaded.
- GitHub rate limits pace big uploads, at about 70 writes per minute per tab.
- Space from deleted files only comes back after **Reclaim space**, and GitHub frees it on its
  own schedule.
- Like any web app, you trust the code the site serves; self-host for full control.

## Roadmap

Sharing via X25519 key wrapping, optional video transcoding, lossless JPEG→JXL, and a native
share-target for mobile uploads.

> New here? Read the **[learning guide](docs/GUIDE.md)**: stack, architecture, flows and every algorithm explained.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (SPA + PWA)"]
    UI[React UI] --> Core["Vault core<br/>WebCrypto · Argon2id · RVC1"]
    Core --> Pool[Web Worker pool]
  end
  Browser -- "/api/auth/* (same origin)" --> W["Cloudflare Worker<br/>OAuth BFF (stateless)"]
  W -- "code exchange / refresh / revoke" --> GH[(github.com)]
  Pool -- "ciphertext only (CORS)" --> API[(api.github.com<br/>repovault-index<br/>repovault-data-NNNN)]
```

The Worker handles authentication only. File bytes go directly between the browser and
api.github.com.

## Repository layout

| Path               | What                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/web`         | React 19 + Vite SPA                                                                                                                        |
| `apps/worker`      | Hono auth BFF on Cloudflare Workers + static assets                                                                                        |
| `packages/core`    | Pure TS crypto, `RVC1` codec, chunking, manifest + merge                                                                                   |
| `packages/github`  | Typed GitHub client, git-data commit helper, rate budget                                                                                   |
| `tools/decrypt-py` | Offline decryptor: `python decrypt.py --vault <index clone> --data <data clones…> --out <dir>`                                             |
| `scripts/spikes`   | Phase 0 GitHub App spike                                                                                                                   |
| `docs/`            | [DECISIONS](docs/DECISIONS.md) · [FORMAT](docs/FORMAT.md) · [SECURITY](docs/SECURITY.md) · [SETUP](docs/SETUP.md) · [GUIDE](docs/GUIDE.md) |

## Quick start

```sh
pnpm install
cp apps/worker/.dev.vars.example apps/worker/.dev.vars   # fill in; see docs/SETUP.md
pnpm dev          # Vite :5173 + wrangler dev :8787
pnpm test         # Vitest (all workspaces)
pnpm lint && pnpm typecheck && pnpm build
pnpm run deploy:prod   # production: checks, build, `wrangler deploy` (after `wrangler login` + secrets)
```

### Decrypt offline

```sh
git clone https://github.com/<you>/repovault-index
git clone https://github.com/<you>/repovault-data-0001   # …and every other data repo
pip install ./tools/decrypt-py
repovault-decrypt --vault repovault-index --data repovault-data-* --out restored
```

## Security

See [docs/SECURITY.md](docs/SECURITY.md). In short: there is no password reset. Your vault
passphrase or recovery key is the only way to decrypt your files.
