/** Plaintext README written into every RepoVault repo (SPEC §4.3). Contains nothing secret. */
export function repoReadme(kind: 'index' | 'data'): string {
  return `# RepoVault encrypted ${kind === 'index' ? 'index' : 'data store'}

This repository is an **end-to-end encrypted RepoVault store**. Everything except this README
${kind === 'index' ? 'and `vault.json` (public key-wrapping parameters, no secrets) ' : ''}is ciphertext.
File names, contents and thumbnails are encrypted in the browser before upload; GitHub never sees
them.

- **Do not edit, rename or delete files here by hand.** Doing so can make your vault unreadable.
- Open your vault in the RepoVault app with your vault passphrase or recovery key.
- To decrypt offline without the app, use the open-source tool \`tools/decrypt-py\` from the RepoVault
  project and your passphrase or recovery key. The format is documented in \`docs/FORMAT.md\`.
- There is no password reset. Without the passphrase or recovery key the data cannot be recovered.
`;
}
