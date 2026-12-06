/**
 * First-run setup (SPEC §4.3). Order matters: keys are generated locally first, the user must save
 * and confirm the recovery key, and only then is anything written to GitHub.
 */
import type { CreatedVault } from '@repovault/core';
import { Check, Copy, Download, KeyRound, Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Card, Centered, inputClass } from '../components/ui';
import { type Strength, checkStrength } from '../lib/strength';
import { isValidPrefix } from '../lib/settings';
import { useApp } from '../store';
import { workerKdf } from '../vault/kdf';
import { NoAccessError } from '../vault/service';

type Step = 'intro' | 'passphrase' | 'recovery' | 'confirm' | 'creating';

const LABELS = ['Too weak', 'Too weak', 'Weak', 'Good', 'Strong'];

export function SetupWizard() {
  const [step, setStep] = useState<Step>('intro');
  const [created, setCreated] = useState<CreatedVault | null>(null);

  return (
    <Centered>
      <Card>
        <p className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500">
          Set up your vault · step{' '}
          {['intro', 'passphrase', 'recovery', 'confirm', 'creating'].indexOf(step) + 1} of 5
        </p>
        {step === 'intro' && <Intro onNext={() => setStep('passphrase')} />}
        {step === 'passphrase' && (
          <PassphraseStep
            onCreated={(c) => {
              setCreated(c);
              setStep('recovery');
            }}
          />
        )}
        {step === 'recovery' && created && (
          <RecoveryStep recoveryKey={created.recoveryKey} onNext={() => setStep('confirm')} />
        )}
        {step === 'confirm' && created && (
          <ConfirmStep
            recoveryKey={created.recoveryKey}
            onBack={() => setStep('recovery')}
            onNext={() => setStep('creating')}
          />
        )}
        {step === 'creating' && created && <CreatingStep created={created} />}
      </Card>
    </Centered>
  );
}

function Intro({ onNext }: { onNext: () => void }) {
  const { settings, setSettings, user } = useApp();
  const [prefix, setPrefix] = useState(settings.prefix);
  const valid = isValidPrefix(prefix);
  return (
    <>
      <h1 className="text-2xl font-semibold text-zinc-900 dark:text-white">Create your vault</h1>
      <div className="mt-4 space-y-3 text-sm text-zinc-700 dark:text-zinc-300">
        <p>
          You're signed in to GitHub as <strong>{user?.login}</strong>. That's your{' '}
          <strong>GitHub login</strong>: it lets RepoVault store encrypted data in your account.
        </p>
        <p>
          Next you'll choose a <strong>vault passphrase</strong>. It encrypts everything and never
          leaves this device. GitHub never sees it, and neither does RepoVault.
        </p>
        <Alert tone="warn">
          There is <strong>no password reset</strong>. You'll also get a recovery key. If you lose
          both the passphrase and the recovery key, your files can't be recovered by anyone.
        </Alert>
        <p>
          RepoVault will create two private repositories: <code>{prefix}-index</code> and{' '}
          <code>{prefix}-data-0001</code>.
        </p>
        <details className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
          <summary className="cursor-pointer text-zinc-600 dark:text-zinc-400">
            Advanced: repository name prefix
          </summary>
          <label className="mt-3 block text-sm">
            <span className="text-zinc-600 dark:text-zinc-400">
              Prefix (lower case letters, digits, dashes)
            </span>
            <input
              className={`${inputClass} mt-1`}
              value={prefix}
              onChange={(e) => setPrefix(e.target.value.trim())}
            />
          </label>
          {!valid && (
            <p className="mt-1 text-xs text-red-600">
              Use 1–30 lower-case letters, digits or dashes.
            </p>
          )}
          <p className="mt-2 text-xs text-zinc-500">
            On a new device, enter the same prefix to find your vault.
          </p>
        </details>
      </div>
      <div className="mt-6 flex justify-end">
        <Button
          disabled={!valid}
          onClick={() => {
            setSettings({ ...settings, prefix });
            onNext();
          }}
        >
          Choose a passphrase
        </Button>
      </div>
    </>
  );
}

function PassphraseStep({ onCreated }: { onCreated: (c: CreatedVault) => void }) {
  const login = useApp((s) => s.user?.login ?? '');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  // Keyed by the passphrase it was computed for, so a stale result is never shown.
  const [checked, setChecked] = useState<{ pw: string; result: Strength } | null>(null);
  const strength = pw && checked?.pw === pw ? checked.result : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!pw) return;
    let live = true;
    const t = setTimeout(() => {
      void checkStrength(pw, [login, 'repovault', 'github']).then(
        (result) => live && setChecked({ pw, result }),
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [pw, login]);

  const strongEnough = (strength?.score ?? 0) >= 3;
  const matches = pw.length > 0 && pw === pw2;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!strongEnough || !matches) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await workerKdf.create(pw));
    } catch {
      setError('Could not generate keys on this device. Please try again.');
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <h1 className="text-2xl font-semibold text-zinc-900 dark:text-white">
        Choose a vault passphrase
      </h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
        A few unrelated words make a strong, memorable passphrase. Don't reuse your GitHub password.
      </p>
      <label className="mt-5 block text-sm font-medium text-zinc-800 dark:text-zinc-200">
        Vault passphrase
        <input
          type="password"
          autoComplete="new-password"
          className={`${inputClass} mt-1`}
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          autoFocus
        />
      </label>
      <div className="mt-2" aria-live="polite">
        <div className="flex gap-1" aria-hidden>
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className={`h-1.5 flex-1 rounded ${
                strength && strength.score > i
                  ? strength.score >= 3
                    ? 'bg-emerald-500'
                    : 'bg-amber-500'
                  : 'bg-zinc-200 dark:bg-zinc-800'
              }`}
            />
          ))}
        </div>
        {strength && (
          <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
            Strength: <strong>{LABELS[strength.score]}</strong>
            {strength.warning && ` · ${strength.warning}`}
            {!strongEnough && strength.suggestions[0] && ` · ${strength.suggestions[0]}`}
          </p>
        )}
      </div>
      <label className="mt-4 block text-sm font-medium text-zinc-800 dark:text-zinc-200">
        Repeat passphrase
        <input
          type="password"
          autoComplete="new-password"
          className={`${inputClass} mt-1`}
          value={pw2}
          onChange={(e) => setPw2(e.target.value)}
        />
      </label>
      {pw2 && !matches && <p className="mt-1 text-xs text-red-600">The passphrases don't match.</p>}
      {error && (
        <div className="mt-4">
          <Alert tone="error">{error}</Alert>
        </div>
      )}
      <div className="mt-6 flex justify-end">
        <button
          type="submit"
          disabled={!strongEnough || !matches || busy}
          className={buttonPrimary}
        >
          {busy ? (
            <>
              <Loader2 aria-hidden className="size-4 animate-spin" /> Generating keys…
            </>
          ) : (
            'Continue'
          )}
        </button>
      </div>
    </form>
  );
}

const buttonPrimary =
  'inline-flex items-center justify-center gap-2 rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-white dark:text-zinc-900';

function RecoveryStep({ recoveryKey, onNext }: { recoveryKey: string; onNext: () => void }) {
  const login = useApp((s) => s.user?.login ?? '');
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  function download() {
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
    setSaved(true);
  }

  async function copy() {
    await navigator.clipboard.writeText(recoveryKey);
    setCopied(true);
    setSaved(true);
  }

  return (
    <>
      <h1 className="flex items-center gap-2 text-2xl font-semibold text-zinc-900 dark:text-white">
        <KeyRound aria-hidden className="size-6" /> Save your recovery key
      </h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
        This is the only way back in if you forget your passphrase. Store it offline, for example
        printed or in a password manager.
      </p>
      <p
        className="mt-4 select-all break-words rounded-lg bg-zinc-100 p-4 text-center font-mono text-base leading-relaxed tracking-wider text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100"
        aria-label="Recovery key"
      >
        {recoveryKey}
      </p>
      <div className="mt-3 flex gap-2">
        <Button variant="secondary" onClick={download}>
          <Download aria-hidden className="size-4" /> Download .txt
        </Button>
        <Button variant="secondary" onClick={() => void copy()}>
          {copied ? (
            <Check aria-hidden className="size-4" />
          ) : (
            <Copy aria-hidden className="size-4" />
          )}
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <div className="mt-6 flex justify-end">
        <Button disabled={!saved} onClick={onNext}>
          I've saved it
        </Button>
      </div>
    </>
  );
}

/** Pick 4 distinct character positions (ignoring dashes) for the retype check. */
function pickPositions(len: number): number[] {
  const out = new Set<number>();
  const r = new Uint32Array(16);
  crypto.getRandomValues(r);
  for (const v of r) {
    out.add(v % len);
    if (out.size === 4) break;
  }
  return [...out].sort((a, b) => a - b);
}

function ConfirmStep({
  recoveryKey,
  onBack,
  onNext,
}: {
  recoveryKey: string;
  onBack: () => void;
  onNext: () => void;
}) {
  const chars = useMemo(() => recoveryKey.replace(/-/g, ''), [recoveryKey]);
  const positions = useMemo(() => pickPositions(chars.length), [chars]);
  const [answers, setAnswers] = useState(['', '', '', '']);
  const ok = positions.every((p, i) => answers[i]?.toUpperCase() === chars[p]);

  return (
    <>
      <h1 className="text-2xl font-semibold text-zinc-900 dark:text-white">
        Confirm your recovery key
      </h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
        Type these characters from your saved key (counting from 1, ignoring dashes).
      </p>
      <div className="mt-5 grid grid-cols-4 gap-3">
        {positions.map((p, i) => (
          <label key={p} className="text-center text-sm text-zinc-700 dark:text-zinc-300">
            #{p + 1}
            <input
              className={`${inputClass} mt-1 text-center font-mono uppercase`}
              maxLength={1}
              value={answers[i]}
              onChange={(e) => setAnswers((a) => a.map((x, j) => (j === i ? e.target.value : x)))}
              aria-label={`Character ${p + 1}`}
            />
          </label>
        ))}
      </div>
      <div className="mt-6 flex justify-between">
        <Button variant="ghost" onClick={onBack}>
          Show key again
        </Button>
        <Button disabled={!ok} onClick={onNext}>
          Create vault
        </Button>
      </div>
    </>
  );
}

/** One setup run per (keys, attempt): StrictMode re-runs effects in dev, and setup must not race itself. */
const runs = new WeakMap<CreatedVault, { attempt: number; promise: Promise<void> }>();

function CreatingStep({ created }: { created: CreatedVault }) {
  const completeSetup = useApp((s) => s.completeSetup);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    let run = runs.get(created);
    if (!run || run.attempt !== attempt) {
      run = { attempt, promise: completeSetup(created) };
      runs.set(created, run);
    }
    run.promise.catch((e: unknown) => {
      if (!live || e instanceof NoAccessError) return; // store moved to the no-access screen
      setError(e instanceof Error ? e.message : 'Setup failed');
    });
    return () => {
      live = false;
    };
  }, [created, completeSetup, attempt]);

  return (
    <>
      <h1 className="text-2xl font-semibold text-zinc-900 dark:text-white">Creating your vault</h1>
      {!error ? (
        <p className="mt-4 flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
          <Loader2 aria-hidden className="size-4 animate-spin" /> Creating private repositories and
          writing the encrypted index…
        </p>
      ) : (
        <div className="mt-4 space-y-4">
          <Alert tone="error">{error}</Alert>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            It's safe to retry: setup picks up where it stopped. Your recovery key stays the same.
          </p>
          <Button
            onClick={() => {
              setError(null);
              setAttempt((a) => a + 1);
            }}
          >
            Retry
          </Button>
        </div>
      )}
    </>
  );
}
