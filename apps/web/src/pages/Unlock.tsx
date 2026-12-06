import { WrongKeyError } from '@repovault/core';
import { Loader2, Lock } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Alert, Button, Card, Centered, inputClass } from '../components/ui';
import { useApp } from '../store';

export function Unlock() {
  const { unlock, user, logout } = useApp();
  const [mode, setMode] = useState<'passphrase' | 'recovery'>('passphrase');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!value) return;
    setBusy(true);
    setError(null);
    try {
      await unlock({ kind: mode, value });
    } catch (err) {
      setError(
        err instanceof WrongKeyError
          ? mode === 'passphrase'
            ? 'That vault passphrase is not correct.'
            : 'That recovery key is not correct.'
          : 'Could not unlock on this device. Please try again.',
      );
      setBusy(false);
    }
  }

  return (
    <Centered>
      <Card>
        <h1 className="flex items-center gap-2 text-2xl font-semibold text-zinc-900 dark:text-white">
          <Lock aria-hidden className="size-6" /> Unlock your vault
        </h1>
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
          Signed in to GitHub as <strong>{user?.login}</strong>. Enter your{' '}
          <strong>vault passphrase</strong> (not your GitHub password) to decrypt your files on this
          device.
        </p>
        <div
          className="mt-5 flex gap-1 rounded-lg bg-zinc-100 p-1 text-sm dark:bg-zinc-950"
          role="tablist"
        >
          {(['passphrase', 'recovery'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => {
                setMode(m);
                setValue('');
                setError(null);
              }}
              className={`flex-1 rounded-md px-3 py-1.5 ${mode === m ? 'bg-white shadow-sm dark:bg-zinc-800' : 'text-zinc-600 dark:text-zinc-400'}`}
            >
              {m === 'passphrase' ? 'Passphrase' : 'Recovery key'}
            </button>
          ))}
        </div>
        <form onSubmit={submit} className="mt-4">
          <label className="block text-sm font-medium text-zinc-800 dark:text-zinc-200">
            {mode === 'passphrase' ? 'Vault passphrase' : 'Recovery key'}
            <input
              type={mode === 'passphrase' ? 'password' : 'text'}
              autoComplete={mode === 'passphrase' ? 'current-password' : 'off'}
              spellCheck={false}
              className={`${inputClass} mt-1 ${mode === 'recovery' ? 'font-mono uppercase' : ''}`}
              placeholder={mode === 'recovery' ? 'XXXX-XXXX-…' : ''}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoFocus
            />
          </label>
          {error && (
            <div className="mt-3">
              <Alert tone="error">{error}</Alert>
            </div>
          )}
          <div className="mt-6 flex items-center justify-between">
            <Button variant="ghost" onClick={() => void logout()}>
              Sign out of GitHub
            </Button>
            <Button type="submit" disabled={!value || busy}>
              {busy && <Loader2 aria-hidden className="size-4 animate-spin" />}{' '}
              {busy ? 'Unlocking…' : 'Unlock'}
            </Button>
          </div>
        </form>
      </Card>
    </Centered>
  );
}
