# RepoVault

Zero-knowledge, end-to-end encrypted storage for photos, videos and files, kept in **private
GitHub repositories you own**. Sign in with GitHub, choose a vault passphrase, and RepoVault
encrypts, optionally compresses and chunks your files in the browser, then uploads them to its own
private repos. GitHub only ever stores ciphertext.

> **Status:** Phase 3 implemented (encrypted uploads, gallery, lightbox, favorites, albums, trash), awaiting the manual acceptance test in [SETUP.md](docs/SETUP.md). Next: Phase 4 (streaming video, fsck, reclaim space). See [`SPEC.md`](SPEC.md) §12 for the roadmap.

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

| Path               | What                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `apps/web`         | React 19 + Vite SPA                                                                                               |
| `apps/worker`      | Hono auth BFF on Cloudflare Workers + static assets                                                               |
| `packages/core`    | Pure TS crypto, `RVC1` codec, chunking, manifest + merge                                                          |
| `packages/github`  | Typed GitHub client, git-data commit helper, rate budget                                                          |
| `tools/decrypt-py` | Offline reference decryptor (Python)                                                                              |
| `scripts/spikes`   | Phase 0 GitHub App spike                                                                                          |
| `docs/`            | [DECISIONS](docs/DECISIONS.md) · [FORMAT](docs/FORMAT.md) · [SECURITY](docs/SECURITY.md) · [SETUP](docs/SETUP.md) |

## Quick start

```sh
pnpm install
cp apps/worker/.dev.vars.example apps/worker/.dev.vars   # fill in; see docs/SETUP.md
pnpm dev          # Vite :5173 + wrangler dev :8787
pnpm test         # Vitest (all workspaces)
pnpm lint && pnpm typecheck && pnpm build
```

## Security

See [docs/SECURITY.md](docs/SECURITY.md). In short: there is no password reset. Your vault
passphrase or recovery key is the only way to decrypt your files.
