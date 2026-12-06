# RepoVault — Claude Code project memory

- The full spec is in `SPEC.md`. Read the relevant section before starting any task; it's the source of truth.
- Decisions and verified facts go in `docs/DECISIONS.md`; the byte format contract is `docs/FORMAT.md`. Don't change the format after Phase 2 without asking.
- Commands: `pnpm dev` (Vite + wrangler dev), `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm build`.
- Security invariants: no plaintext file data, names, thumbnails or keys leave the browser. No secrets in the client bundle or git (`.dev.vars` is gitignored). Tokens never go in URLs or localStorage.
- Ask before: production deploys, registering anything on GitHub/Cloudflare, large new dependencies, format changes.
- After each phase: typecheck, lint, test, conventional commits, update docs, then stop and summarize for review.
