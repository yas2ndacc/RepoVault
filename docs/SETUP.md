# Manual setup

These steps are done **by you, by hand** (SPEC §11). Claude Code doesn't register anything on
GitHub or Cloudflare. Nothing here goes into git: secrets live in `wrangler secret` (prod) and
`apps/worker/.dev.vars` (local, gitignored).

## 1. Local prerequisites

```sh
nvm use            # Node from .nvmrc (≥ 22.12)
corepack enable    # pnpm version pinned in package.json#packageManager
pnpm install
```

## 2. Register the GitHub App (dev instance)

Use a separate **dev** app for localhost, and later a **prod** app for the workers.dev origin.
Callback URLs are per-app, and this keeps prod secrets off your laptop.

1. Open **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**
   (<https://github.com/settings/apps/new>).
2. **GitHub App name:** `RepoVault Dev (<your-login>)`. Names are globally unique.
3. **Homepage URL:** `http://localhost:5173`
4. **Callback URLs** (click "Add Callback URL" for the second):
   - `http://localhost:5173/api/auth/callback`: the app's sign-in (through the Vite proxy)
   - `http://localhost:8787/api/auth/callback`: the Phase 0 spike
     (prod app: only `https://repovault.<account>.workers.dev/api/auth/callback`)
5. ☑ **Expire user authorization tokens**
6. ☑ **Request user authorization (OAuth) during installation**
7. ☐ Enable Device Flow (leave off)
8. **Setup URL:** leave empty. ☐ Redirect on update.
9. **Webhook:** uncheck **Active**.
10. **Permissions → Repository permissions:**
    - **Contents:** Read and write
    - **Metadata:** Read-only (mandatory, preselected)
    - **Repository creation:** Read and write. _If it's not listed under Repository permissions,
      look under **Account permissions** and note where you found it, so it can be recorded in
      docs/DECISIONS.md ADR-001._
    - Everything else: **No access**. In particular, do **not** grant _Administration_.
11. **Where can this GitHub App be installed?** _Only on this account_ for dev.
    _Any account_ for the prod app.
12. **Create GitHub App.**
13. On the app page, copy the **Client ID** (`Iv23…`). Click **Generate a new client secret** and
    copy it immediately. Note the **public link** slug (`https://github.com/apps/<slug>`).
    You don't need a private key: we only use user tokens.

## 3. Local secrets

```sh
cp apps/worker/.dev.vars.example apps/worker/.dev.vars
openssl rand -base64 32     # → SESSION_COOKIE_KEY
```

Fill in `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_APP_SLUG` (from
`https://github.com/apps/<slug>`) and `SESSION_COOKIE_KEY`. Keep `APP_ORIGIN=http://localhost:5173`. Check `git status`: `.dev.vars` must **not** show up.

## 4. Run the Phase 0 auth spike (needed before Phase 2)

Use a **test GitHub account** (or your own, if you're fine with one throwaway private repo).
Stop `pnpm dev` first: the spike listens on port 8787.

```sh
# a) Install flow: on the install page choose "Only select repositories".
#    First try selecting ZERO repos. If GitHub refuses, pick one existing repo and note that.
pnpm spike:github-app -- --flow install --app-slug <slug>

# b) Authorize flow (PKCE S256), with the app already installed:
pnpm spike:github-app -- --flow authorize
```

Each run prints PASS/FAIL lines and writes a report to `scripts/spikes/out/` (gitignored). The
report contains no tokens. Send me the PASS/FAIL output and tell me whether a zero-repo selection
was allowed. Afterwards **delete the `repovault-spike-*` repos** by hand
(repo → Settings → Danger Zone). The app deliberately can't delete repos.

## 5. Local development

```sh
pnpm dev     # Vite on :5173 (proxies /api → :8787) + wrangler dev on :8787
```

Open <http://localhost:5173> in **Chrome or Firefox**. The session cookies are `__Host-`/`Secure`;
those browsers allow that on `http://localhost`, but Safari doesn't, so Safari only works on the
deployed HTTPS origin.

### Phase 2 manual acceptance test

Use the test account. Start with no `repovault-*` repos on it (delete leftovers first).

1. **Sign in:** click **Continue with GitHub** and approve. You land on `/app`.
   - If the app isn't installed: click **Install on GitHub** and choose _Only select repositories_
     (pick one small repo if GitHub insists), then **Install & Authorize**.
2. **Create the vault:** go through the wizard. Use a strong passphrase (the meter must reach
   _Good_), then download or copy the recovery key (the create button unlocks after that).
3. **Check GitHub:** two **private** repos now exist, `repovault-index` (`README.md`,
   `vault.json`, `manifest/root.enc`) and `repovault-data-0001` (`README.md`). The commit messages
   are `rv: init`. Open `vault.json`: no passphrase, only base64 blobs.
4. **Lock / unlock:** click **Lock**, then unlock with the passphrase. Lock again and unlock with
   the recovery key. Try a wrong passphrase: you should see a clean "not correct" message.
5. **Auto-lock:** optional. Temporarily set `autoLockMinutes` to 1 in DevTools → Application →
   Local Storage → `rv.settings.v1`, reload, unlock, and wait about 75 s without touching anything.
6. **No token leaks:** in DevTools → Application, Local/Session Storage hold only
   `rv.settings.v1`. Cookies hold only `__Host-rv_session` (HttpOnly). No URL in the history
   contains `ghu_`/`ghr_`.
7. **Sign out**, then sign in again in a **second browser** (or a private window). It goes straight
   to _Unlock your vault_. Unlock with the passphrase.

### Phase 3 manual acceptance test

Have a mixed folder ready: ~30 photos (some portrait, some > 2 MB), a short video, a PDF, a CSV
or text file, and if you have one, an iPhone HEIC.

1. **Upload:** unlock, then drag the folder's files onto the page (or click **Upload**). The panel
   shows progress, an ETA, and "compression saved …" for text-like files. Click **Pause**: progress
   stops. Click **Resume**: it continues.
2. **Check GitHub:** `repovault-data-0001` gains a few `rv: add N objects` commits containing only
   random paths under `c/` and `t/`. There are no file names anywhere. `repovault-index` gains
   `manifest/files/YYYY-MM.enc` and an updated `root.enc`.
3. **Gallery:** photos are grouped by the month they were **taken** (EXIF), with portrait photos
   upright. Search a file name and filter by type. The video tile shows its duration.
4. **Lightbox:** open a large photo (preview appears quickly) and click it or 🔍 for the original.
   Use the arrow keys to move between photos. Play the video. Download the PDF and check it opens.
5. **Dedupe:** upload the same files again. They show "Already in vault" and nothing new is
   committed.
6. **Favorites / albums / trash:** heart a photo, create an album and add a few photos to it.
   Trash a photo, then restore it. Trash another and use **Delete forever**: its `c/…` object
   disappears from the data repo's tree.
7. **Another device:** lock, then sign in from a second browser and unlock. Everything above,
   including albums and favorites, is there.
8. **Two tabs:** open two tabs, unlock both, and upload different files in each at the same time.
   After both finish, reload: every file is present.
9. **Resume:** start a big upload and reload the tab midway (confirm the "leave site?" prompt).
   After unlocking, the panel says some files didn't finish. Select the same files again: the saved
   ones are skipped and the rest upload.
10. **HEIC (Chrome/Firefox):** it uploads and downloads fine but shows a placeholder tile (see
    ADR-012 §8).

## 6. Cloudflare (only for the production deploy, Phase 6, after approval)

1. Create a free account at <https://dash.cloudflare.com/sign-up> and verify your email.
2. `pnpm --filter @repovault/worker exec wrangler login`
3. Register the **prod** GitHub App (§2 with the prod URLs, "Any account").
4. Set the secrets (each command prompts for the value, so it never lands in shell history):
   ```sh
   cd apps/worker
   pnpm exec wrangler secret put GITHUB_CLIENT_ID
   pnpm exec wrangler secret put GITHUB_CLIENT_SECRET
   pnpm exec wrangler secret put SESSION_COOKIE_KEY   # a NEW openssl rand -base64 32
   pnpm exec wrangler secret put APP_ORIGIN           # https://repovault.<account>.workers.dev
   ```
5. Deploy happens from CI with manual approval (set up in Phase 6). Don't run `wrangler deploy`
   ad hoc.
