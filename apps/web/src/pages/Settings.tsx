/**
 * Settings (SPEC §9, §12 Phases 4–6): storage usage, security (auto-lock, passphrase, recovery
 * key), Space Saver, maintenance (check, reclaim space, export) and how the data is protected.
 */
import { WrongKeyError } from '@repovault/core';
import {
  Check,
  Copy,
  Download,
  HardDrive,
  KeyRound,
  Loader2,
  ShieldCheck,
  Wrench,
} from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useMemo, useState } from 'react';
import { Alert, Button, inputClass } from '../components/ui';
import { useManifestVersion } from '../hooks';
import { formatBytes } from '../lib/format';
import { downloadRecoveryKey } from '../lib/recovery';
import { type Strength, checkStrength } from '../lib/strength';
import { type Library, useApp } from '../store';
import { stats } from '../vault/library';
import {
  type FsckReport,
  exportZip,
  fsck,
  reclaimSpace,
  removeOrphans,
  saveResponse,
  usage,
} from '../vault/maintenance';

export function Settings({ lib }: { lib: Library }) {
  const version = useManifestVersion(lib.manifest);
  const s = useMemo(() => stats(lib.manifest), [lib, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const shards = useMemo(() => usage(lib.ctx), [lib, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const saved = Math.max(0, s.originalBytes - s.storedBytes);
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-4 sm:p-6">
      <Section icon={<HardDrive className="size-5" />} title="Storage">
        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <Stat label="Files" value={s.files.toLocaleString()} />
          <Stat
            label="Photos · videos"
            value={`${s.photos.toLocaleString()} · ${s.videos.toLocaleString()}`}
          />
          <Stat label="Original size" value={formatBytes(s.originalBytes)} />
          <Stat
            label="Stored (encrypted)"
            value={formatBytes(s.storedBytes)}
            hint={
              saved > 0
                ? `compression saved ${formatBytes(saved)}`
                : 'photos and videos rarely compress'
            }
          />
        </dl>
        <ul className="mt-4 space-y-3">
          {shards.map((sh) => {
            const pct = Math.min(100, (sh.bytesUsed / sh.capBytes) * 100);
            return (
              <li key={sh.id} className="text-sm">
                <div className="flex justify-between gap-2 text-zinc-700 dark:text-zinc-300">
                  <span className="truncate font-mono text-xs">{sh.repo}</span>
                  <span className="shrink-0 text-xs text-zinc-500">
                    {formatBytes(sh.bytesUsed)} of {formatBytes(sh.capBytes)} · {sh.files} files
                    {sh.sealed ? ' · full' : ''}
                  </span>
                </div>
                <div className="mt-1 h-2 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
                  <div
                    className={`h-full ${sh.sealed ? 'bg-zinc-400' : 'bg-blue-600'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
        <p className="mt-3 text-xs text-zinc-500">
          When a data repo fills up, RepoVault creates the next one automatically. GitHub asks that
          repos stay small; each holds about {formatBytes(shards[0]?.capBytes ?? 0)}.
        </p>
      </Section>

      <SecuritySection />
      <SpaceSaver lib={lib} />
      <Maintenance lib={lib} />
      <Protection />
    </div>
  );
}

function Section({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
      <h2 className="mb-4 flex items-center gap-2 text-lg font-semibold text-zinc-900 dark:text-white">
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
      <dt className="text-xs text-zinc-500">{label}</dt>
      <dd className="mt-1 font-semibold text-zinc-900 dark:text-white">{value}</dd>
      {hint && <dd className="mt-0.5 text-xs text-zinc-500">{hint}</dd>}
    </div>
  );
}

function SecuritySection() {
  const { settings, setSettings, rekey, user } = useApp();
  const [mode, setMode] = useState<'idle' | 'passphrase' | 'recovery'>('idle');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [strength, setStrength] = useState<{ pw: string; s: Strength } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (mode !== 'passphrase' || !next) return;
    let live = true;
    void checkStrength(next, [user?.login ?? '', 'repovault']).then(
      (s) => live && setStrength({ pw: next, s }),
    );
    return () => {
      live = false;
    };
  }, [next, mode, user]);
  const score = strength?.pw === next ? strength.s.score : 0;

  const reset = () => {
    setMode('idle');
    setCurrent('');
    setNext('');
    setConfirm('');
    setError(null);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (mode === 'passphrase' && (score < 3 || next !== confirm)) return;
    setBusy(true);
    try {
      const key = await rekey(
        { kind: 'passphrase', value: current },
        mode === 'passphrase' ? { kind: 'passphrase', newPassphrase: next } : { kind: 'recovery' },
      );
      if (key) setNewKey(key);
      setDone(
        mode === 'passphrase'
          ? 'Passphrase changed. Use the new one from now on, on every device.'
          : null,
      );
      reset();
    } catch (err) {
      setError(
        err instanceof WrongKeyError
          ? 'That passphrase is not correct.'
          : err instanceof Error
            ? err.message
            : 'Failed',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section icon={<KeyRound className="size-5" />} title="Security">
      <label className="flex items-center justify-between gap-4 text-sm text-zinc-700 dark:text-zinc-300">
        Lock automatically after inactivity
        <select
          className={`${inputClass} w-auto`}
          value={settings.autoLockMinutes}
          onChange={(e) => setSettings({ ...settings, autoLockMinutes: Number(e.target.value) })}
        >
          {[1, 5, 15, 30, 60, 240].map((m) => (
            <option key={m} value={m}>
              {m < 60 ? `${m} min` : `${m / 60} h`}
            </option>
          ))}
        </select>
      </label>
      <p className="mt-1 text-xs text-zinc-500">This device only.</p>

      {done && (
        <div className="mt-4">
          <Alert tone="info">{done}</Alert>
        </div>
      )}
      {newKey && (
        <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950/40">
          <p className="text-sm font-medium text-amber-900 dark:text-amber-200">
            Your new recovery key. The old one no longer works. Save this now: it won&apos;t be
            shown again.
          </p>
          <p className="mt-2 select-all break-words font-mono text-sm tracking-wider text-zinc-900 dark:text-zinc-100">
            {newKey}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              variant="secondary"
              onClick={() => downloadRecoveryKey(newKey, user?.login ?? '')}
            >
              <Download aria-hidden className="size-4" /> Download .txt
            </Button>
            <Button
              variant="secondary"
              onClick={() => void navigator.clipboard.writeText(newKey).then(() => setCopied(true))}
            >
              {copied ? (
                <Check aria-hidden className="size-4" />
              ) : (
                <Copy aria-hidden className="size-4" />
              )}
              {copied ? 'Copied' : 'Copy'}
            </Button>
            <Button variant="ghost" onClick={() => setNewKey(null)}>
              I&apos;ve saved it
            </Button>
          </div>
        </div>
      )}

      {mode === 'idle' ? (
        <div className="mt-4 flex flex-wrap gap-2">
          <Button
            variant="secondary"
            onClick={() => {
              setDone(null);
              setMode('passphrase');
            }}
          >
            Change passphrase
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              setDone(null);
              setMode('recovery');
            }}
          >
            Create a new recovery key
          </Button>
        </div>
      ) : (
        <form onSubmit={(e) => void submit(e)} className="mt-4 space-y-3">
          <label className="block text-sm text-zinc-700 dark:text-zinc-300">
            Current passphrase
            <input
              type="password"
              autoComplete="current-password"
              required
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              className={`${inputClass} mt-1`}
            />
          </label>
          {mode === 'passphrase' && (
            <>
              <label className="block text-sm text-zinc-700 dark:text-zinc-300">
                New passphrase
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={12}
                  value={next}
                  onChange={(e) => setNext(e.target.value)}
                  className={`${inputClass} mt-1`}
                />
              </label>
              <p className="text-xs text-zinc-500">
                Strength: {['Very weak', 'Weak', 'Fair', 'Good', 'Strong'][score]}
                {score < 3 && next ? ' (needs at least Good)' : ''}
              </p>
              <label className="block text-sm text-zinc-700 dark:text-zinc-300">
                Repeat new passphrase
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  className={`${inputClass} mt-1`}
                />
              </label>
              {confirm && confirm !== next && (
                <p className="text-xs text-red-600">The passphrases don&apos;t match.</p>
              )}
            </>
          )}
          {mode === 'recovery' && (
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              The current recovery key stops working. Files are not re-encrypted.
            </p>
          )}
          {error && <Alert tone="error">{error}</Alert>}
          <div className="flex gap-2">
            <Button
              type="submit"
              disabled={busy || (mode === 'passphrase' && (score < 3 || next !== confirm))}
            >
              {busy && <Loader2 aria-hidden className="size-4 animate-spin" />}
              {mode === 'passphrase' ? 'Change passphrase' : 'Create new recovery key'}
            </Button>
            <Button variant="ghost" onClick={reset} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Section>
  );
}

function SpaceSaver({ lib }: { lib: Library }) {
  const version = useManifestVersion(lib.manifest);
  const on = useMemo(() => lib.manifest.getRoot().settings.spaceSaver, [lib, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const [asking, setAsking] = useState(false);
  const set = (v: boolean) =>
    void lib.manifest.edit([], (r) => ({ ...r, settings: { ...r.settings, spaceSaver: v } }));
  return (
    <Section icon={<HardDrive className="size-5" />} title="Space Saver">
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        Optionally store new <strong>JPEG/PNG/HEIC photos</strong> as high-quality AVIF instead of
        the original, typically 40–60% smaller. <strong>This is lossy:</strong> the original file is
        not kept, and EXIF data other than the capture date is dropped. Videos and other files are
        never changed.
      </p>
      <div className="mt-3 flex items-center gap-3">
        {on ? (
          <>
            <span className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
              On for new uploads
            </span>
            <Button variant="secondary" onClick={() => set(false)}>
              Turn off
            </Button>
          </>
        ) : asking ? (
          <>
            <span className="text-sm text-zinc-700 dark:text-zinc-300">
              Originals of new photos won&apos;t be kept. Continue?
            </span>
            <Button
              variant="danger"
              onClick={() => {
                set(true);
                setAsking(false);
              }}
            >
              Turn on
            </Button>
            <Button variant="ghost" onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </>
        ) : (
          <Button variant="secondary" onClick={() => setAsking(true)}>
            Turn on Space Saver
          </Button>
        )}
      </div>
    </Section>
  );
}

function Maintenance({ lib }: { lib: Library }) {
  const prefix = useApp((s) => s.settings.prefix);
  const [busy, setBusy] = useState<string | null>(null);
  const [report, setReport] = useState<FsckReport | null>(null);
  const [msg, setMsg] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [confirmReclaim, setConfirmReclaim] = useState(false);

  const run = async (label: string, fn: () => Promise<string | undefined>) => {
    setBusy(label);
    setMsg(null);
    try {
      const text = await fn();
      if (text) setMsg({ tone: 'info', text });
    } catch (e) {
      setMsg({ tone: 'error', text: e instanceof Error ? e.message : 'Failed' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Section icon={<Wrench className="size-5" />} title="Maintenance">
      <div className="space-y-5 text-sm">
        <div>
          <p className="font-medium text-zinc-900 dark:text-white">Check vault</p>
          <p className="text-zinc-600 dark:text-zinc-400">
            Confirms every file's encrypted pieces are in your repos.
          </p>
          <Button
            className="mt-2"
            variant="secondary"
            disabled={!!busy}
            onClick={() =>
              void run('Checking…', async () => {
                const r = await fsck(lib.ctx, (d, t) => setBusy(`Checking repo ${d} of ${t}…`));
                setReport(r);
                return undefined;
              })
            }
          >
            Check now
          </Button>
          {report && (
            <div className="mt-3">
              <Alert tone={report.missing.length ? 'error' : 'info'}>
                Checked {report.checkedFiles.toLocaleString()} files.{' '}
                {report.missing.length
                  ? `${report.missing.length} file(s) have missing pieces: ${report.missing
                      .slice(0, 5)
                      .map((m) => m.file.name)
                      .join(', ')}${report.missing.length > 5 ? '…' : ''}.`
                  : 'Everything is present.'}{' '}
                {report.orphans.length
                  ? `${report.orphans.length} leftover object(s) aren't used by any file.`
                  : ''}
              </Alert>
              {report.orphans.length > 0 && (
                <Button
                  className="mt-2"
                  variant="secondary"
                  disabled={!!busy}
                  onClick={() =>
                    void run('Removing…', async () => {
                      const n = await removeOrphans(lib.ctx, report.orphans);
                      setReport({ ...report, orphans: [] });
                      return `Removed ${n} leftover object(s).`;
                    })
                  }
                >
                  Remove leftovers
                </Button>
              )}
            </div>
          )}
        </div>

        <div>
          <p className="font-medium text-zinc-900 dark:text-white">Reclaim space</p>
          <p className="text-zinc-600 dark:text-zinc-400">
            Deleted files stay in git history and keep using space on GitHub until it's compacted.
            This rewrites each repo's history to a single commit. Close RepoVault on other devices
            first. GitHub may take a few hours to update the repo sizes.
          </p>
          {confirmReclaim ? (
            <div className="mt-2 flex items-center gap-2">
              <span>Compact all {lib.manifest.getRoot().shards.length + 1} repos now?</span>
              <Button
                variant="danger"
                disabled={!!busy}
                onClick={() => {
                  setConfirmReclaim(false);
                  void run('Reclaiming…', async () => {
                    const { removed } = await reclaimSpace(lib.ctx, prefix, (s) =>
                      setBusy(`${s}…`),
                    );
                    return `Done. History compacted${removed ? ` and ${removed} leftover object(s) removed` : ''}.`;
                  });
                }}
              >
                Yes, compact
              </Button>
              <Button variant="ghost" onClick={() => setConfirmReclaim(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button
              className="mt-2"
              variant="secondary"
              disabled={!!busy}
              onClick={() => setConfirmReclaim(true)}
            >
              Reclaim space
            </Button>
          )}
        </div>

        <div>
          <p className="font-medium text-zinc-900 dark:text-white">Export everything</p>
          <p className="text-zinc-600 dark:text-zinc-400">
            Downloads all files (not the trash), decrypted, as one .zip with a manifest.json of
            names, dates and albums. Chrome and Edge stream it straight to disk; other browsers need
            memory for the whole zip. You can also decrypt offline with tools/decrypt-py.
          </p>
          <Button
            className="mt-2"
            variant="secondary"
            disabled={!!busy}
            onClick={() =>
              void run('Exporting…', async () => {
                const res = exportZip(lib.ctx, lib.reader, (d, t) =>
                  setBusy(`Exporting… ${t ? Math.round((d / t) * 100) : 100}%`),
                );
                await saveResponse(
                  res,
                  `repovault-export-${new Date().toISOString().slice(0, 10)}.zip`,
                );
                return 'Export finished.';
              })
            }
          >
            <Download aria-hidden className="size-4" /> Export .zip
          </Button>
        </div>

        {busy && (
          <p className="flex items-center gap-2 text-zinc-600 dark:text-zinc-400" role="status">
            <Loader2 aria-hidden className="size-4 animate-spin" /> {busy}
          </p>
        )}
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      </div>
    </Section>
  );
}

export function Protection() {
  return (
    <Section icon={<ShieldCheck className="size-5" />} title="How your data is protected">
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
          You're never locked in: the format is documented, and an open-source Python tool can
          decrypt a cloned vault offline.
        </li>
        <li>
          Limits of any web app: you trust the code this site serves each time you open it, and a
          compromised device can see what you see. Self-hosting removes the first.
        </li>
      </ul>
    </Section>
  );
}
