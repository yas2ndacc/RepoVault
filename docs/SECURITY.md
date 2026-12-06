# Security model

> **Status:** complete for v1 (Phases 1–6). Byte format: [FORMAT.md](FORMAT.md).

RepoVault is end-to-end encrypted. Files, file names, thumbnails and keys are encrypted in the
browser before anything is sent. GitHub stores only ciphertext. The Cloudflare Worker only handles
the GitHub sign-in and never sees vault data.

## Protects against

- **GitHub or repository compromise.** The repos hold only ciphertext and random object names.
- **Token theft.** A stolen GitHub token gives access to ciphertext, not plaintext. Tokens are kept
  in an encrypted `HttpOnly` cookie and in page memory. They never go in URLs or `localStorage`.
- **Passive network observers.** TLS everywhere, and content is encrypted before transport.

## Does not protect against

- **A malicious update of the app's own code.** Every web app has this trust problem.
  Mitigations: self-hosting, reproducible builds, the open-source offline decryptor.
- **A compromised device** (malware, a malicious extension, someone at an unlocked session).
- **Weak passphrases.** Argon2id slows guessing but can't save a weak passphrase.
- **Metadata leakage.** Object sizes, object counts and commit timestamps are visible to GitHub.

## Recovery

There is **no password reset**. Lose both the vault passphrase and the recovery key, and the data
is unrecoverable by design.

## How sign-in is protected

- The GitHub client secret lives only in Worker secrets. The browser never sees it (a build check
  scans the bundle).
- OAuth uses `state` and PKCE S256. The code exchange happens server-side.
- Access and refresh tokens are stored in an AES-GCM-encrypted, `HttpOnly`, `Secure`,
  `SameSite=Strict` `__Host-` cookie. The page receives only the short-lived access token, keeps it
  in memory, and gets it from a same-origin POST that requires an exact `Origin` match and a custom
  header (CSRF).
- Logout revokes the token at GitHub and clears the cookie.
- The GitHub App gets only _Contents_ (R/W), _Metadata_ (R) and _Repository creation_. Installed
  with _Only select repositories_, it can reach only the repos it created (plus any the user picks).

## How the vault key is protected

- Passphrase → Argon2id (≥ 64 MiB, ≥ 3 passes, calibrated per device) → key-encryption key, which
  wraps a random 256-bit data key. The recovery key wraps the same data key.
- Once unlocked, the data key is a **non-extractable** WebCrypto key held in memory. It's dropped
  on Lock, on auto-lock after inactivity (default 15 min), and on sign-out.
- Wrong secret vs a tampered `vault.json` are reported differently (`keyCheck`).

## Data at rest in the browser

- **IndexedDB** (`rv-<login>-<prefix>`) caches **encrypted** manifest partitions, thumbnail packs
  and chunks by blob SHA (LRU, 500 MB). It also holds upload job records that contain only
  `sha256(name‖size‖mtime)`. Nothing in it is readable without the vault key.
- **Decrypted data** exists only in page memory and as `blob:` URLs. They're revoked on lock.
- **`localStorage`** holds non-secret preferences only: repo prefix and auto-lock minutes.

## Service Worker

The SW precaches the app shell and serves `/stream/<token>/<name>` with Range support for video
seeking and streamed downloads. **It holds no keys, tokens or plaintext.** For each chunk it asks
the open page over a `MessageChannel`. The page decrypts and returns only that chunk. Tokens are
128-bit random, scoped to the page that minted them, and invalidated on lock, so a locked vault
answers 401.

## Web hardening

A strict CSP (`script-src 'self' 'wasm-unsafe-eval'`, `connect-src 'self' https://api.github.com`,
`frame-ancestors 'none'`), HSTS, `nosniff`, `Referrer-Policy: no-referrer`, COOP and a minimal
`Permissions-Policy`. There are no third-party scripts, fonts or analytics. WASM (Argon2id, zstd,
libheif, AVIF) loads from the same origin. The Worker fails closed when a secret is missing.

## Destructive operations

- **Delete forever** removes the file's objects from the data repo tree. Thumbnail packs shared
  with other files stay until **Reclaim space**.
- **Reclaim space** force-pushes a single-commit history per repo. It refuses if the branch moved
  between read and push. Other devices should be closed first, because an edit that lands in the
  remaining window would be lost from history (and fsck would flag it).

## Offline recovery

`tools/decrypt-py` implements FORMAT.md independently (cryptography, argon2-cffi, zstandard). CI
builds a vault with the app's own code and requires the Python tool to restore every file byte for
byte, using either the passphrase or the recovery key.
