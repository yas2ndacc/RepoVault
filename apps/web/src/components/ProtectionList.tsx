/** "How your data is protected": shown on the landing page and in Settings (SPEC §12 Phase 6). */
export function ProtectionList() {
  return (
    <ul className="list-disc space-y-2 pl-5 text-sm text-zinc-700 dark:text-zinc-300">
      <li>
        Files, names, thumbnails and albums are encrypted <strong>in this browser</strong>{' '}
        (AES-256-GCM) before upload. GitHub, the RepoVault server and anyone with access to your
        repos see only random-looking data.
      </li>
      <li>
        Your passphrase never leaves the device. It unlocks your vault key through Argon2id, a
        deliberately slow function that makes guessing expensive.
      </li>
      <li>
        Everything is stored in <strong>your own private GitHub repos</strong>. There is no
        RepoVault database; the server only handles GitHub sign-in and never sees your files.
      </li>
      <li>
        What can be seen: how many encrypted pieces you have, their sizes and when you uploaded.
      </li>
      <li>
        <strong>There is no password reset.</strong> Without your passphrase or recovery key,
        nobody, including us, can recover your files.
      </li>
      <li>
        You're never locked in: the format is documented, and an open-source Python tool can decrypt
        a cloned vault offline.
      </li>
      <li>
        Limits of any web app: you trust the code this site serves each time you open it, and a
        compromised device can see what you see. Self-hosting removes the first.
      </li>
    </ul>
  );
}
