# Security model

> **Status:** crypto (Phase 1) and auth (Phase 2) are in place. Byte format: [FORMAT.md](FORMAT.md).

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
