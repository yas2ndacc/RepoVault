/** Save the recovery key as a .txt download (setup wizard and Settings → new recovery key). */
export function downloadRecoveryKey(recoveryKey: string, login: string): void {
  const text = [
    'RepoVault recovery key',
    '',
    recoveryKey,
    '',
    `GitHub account: ${login}`,
    `Created: ${new Date().toISOString()}`,
    '',
    'This key can unlock your vault if you forget your passphrase.',
    'Keep it somewhere safe and offline. Anyone with this key and access to your GitHub repos can read your files.',
  ].join('\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = Object.assign(document.createElement('a'), {
    href: url,
    download: 'repovault-recovery-key.txt',
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
