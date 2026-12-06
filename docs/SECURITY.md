# Security model

> **Status: draft (Phase 0).** Gets filled out as the crypto (Phase 1) and auth (Phase 2) land.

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
