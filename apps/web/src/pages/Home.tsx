import { HardDrive, Lock, LogOut, ShieldCheck } from 'lucide-react';
import { Button } from '../components/ui';
import { useApp } from '../store';

export function Home() {
  const { user, root, lock, logout, settings } = useApp();
  const shard = root?.shards[0];
  return (
    <div className="min-h-dvh bg-zinc-50 dark:bg-zinc-950">
      <header className="flex items-center justify-between border-b border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900">
        <span className="font-semibold text-zinc-900 dark:text-white">RepoVault</span>
        <div className="flex items-center gap-2">
          {user?.avatarUrl && (
            <img
              src={user.avatarUrl}
              alt=""
              className="size-7 rounded-full"
              referrerPolicy="no-referrer"
            />
          )}
          <span className="hidden text-sm text-zinc-600 sm:inline dark:text-zinc-400">
            {user?.login}
          </span>
          <Button variant="secondary" onClick={lock} title="Lock (keeps you signed in to GitHub)">
            <Lock aria-hidden className="size-4" /> Lock
          </Button>
          <Button
            variant="ghost"
            onClick={() => void logout()}
            title="Sign out of GitHub on this device"
          >
            <LogOut aria-hidden className="size-4" />{' '}
            <span className="sr-only sm:not-sr-only">Sign out</span>
          </Button>
        </div>
      </header>
      <main className="mx-auto max-w-3xl p-6">
        <div className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <h1 className="flex items-center gap-2 text-xl font-semibold text-zinc-900 dark:text-white">
            <ShieldCheck aria-hidden className="size-6 text-emerald-600" /> Vault unlocked
          </h1>
          <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
            Your vault is ready. Uploading and browsing files comes in the next release.
          </p>
          <dl className="mt-5 grid gap-3 text-sm sm:grid-cols-3">
            <Stat
              label="Files"
              value={String(root?.partitions.reduce((n, p) => n + p.count, 0) ?? 0)}
            />
            <Stat label="Storage repos" value={String(root?.shards.length ?? 0)} />
            <Stat label="Auto-lock" value={`${settings.autoLockMinutes} min`} />
          </dl>
          {shard && (
            <p className="mt-5 flex items-center gap-2 text-xs text-zinc-500">
              <HardDrive aria-hidden className="size-4" /> Data repo: {shard.repo}
            </p>
          )}
        </div>
      </main>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
      <dt className="text-zinc-500">{label}</dt>
      <dd className="mt-1 text-lg font-semibold text-zinc-900 dark:text-white">{value}</dd>
    </div>
  );
}
