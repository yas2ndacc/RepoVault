/** Upload progress (SPEC §6, §9): totals, savings, ETA, budget pauses, pause/resume/cancel. */
import { ChevronDown, ChevronUp, Pause, Play, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useUploaderVersion } from '../hooks';
import { formatBytes, formatDuration } from '../lib/format';
import { useApp } from '../store';
import type { ItemStatus, UploadItem, Uploader } from '../vault/uploader';

const LABEL: Record<ItemStatus, string> = {
  queued: 'Waiting',
  preparing: 'Preparing',
  uploading: 'Encrypting & uploading',
  committing: 'Saving',
  done: 'Done',
  duplicate: 'Already in vault',
  cancelled: 'Cancelled',
  error: 'Failed',
};

function totals(items: readonly UploadItem[]): { total: number; uploaded: number } {
  let total = 0;
  let uploaded = 0;
  for (const i of items) {
    if (i.status === 'cancelled' || i.status === 'duplicate') continue;
    uploaded += i.uploaded;
    if (i.status !== 'error') total += i.size;
  }
  return { total, uploaded };
}

export function UploadPanel({ uploader }: { uploader: Uploader }) {
  const version = useUploaderVersion(uploader);
  const snap = useMemo(() => uploader.snapshot(), [uploader, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const budgetUntil = useApp((s) => s.budgetPausedUntil);
  const [open, setOpen] = useState(false);
  const [interrupted, setInterrupted] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [eta, setEta] = useState(0);
  const samples = useRef<{ t: number; bytes: number }[]>([]);

  useEffect(() => {
    void uploader.interrupted().then(setInterrupted, () => undefined);
  }, [uploader, snap.busy]);

  // Once a second: clock for the budget notice, and the ETA from the last ~20 s of throughput.
  useEffect(() => {
    if (!snap.busy) {
      samples.current = [];
      return;
    }
    const timer = setInterval(() => {
      const at = Date.now();
      const { uploaded, total } = totals(uploader.snapshot().items);
      const r = samples.current;
      r.push({ t: at, bytes: uploaded });
      while (r.length > 2 && at - (r[0]?.t ?? at) > 20_000) r.shift();
      const first = r[0] ?? { t: at, bytes: uploaded };
      const bps = (uploaded - first.bytes) / Math.max(1, (at - first.t) / 1000);
      setEta(bps > 0 ? (total - uploaded) / bps : 0);
      setNow(at);
    }, 1000);
    return () => clearInterval(timer);
  }, [snap.busy, uploader]);

  const t = useMemo(() => {
    const live = snap.items.filter((i) => i.status !== 'cancelled');
    const { total, uploaded } = totals(snap.items);
    const done = live.filter((i) => i.status === 'done');
    const original = done.reduce((n, i) => n + i.size, 0);
    const stored = done.reduce((n, i) => n + i.stored, 0);
    return {
      count: live.length,
      finished: live.filter((i) => ['done', 'duplicate', 'error'].includes(i.status)).length,
      failed: live.filter((i) => i.status === 'error').length,
      dupes: live.filter((i) => i.status === 'duplicate').length,
      total,
      uploaded,
      saved: Math.max(0, original - stored),
    };
  }, [snap]);

  if (!snap.items.length && !interrupted) return null;

  const pct = t.total ? Math.min(100, (t.uploaded / t.total) * 100) : snap.busy ? 0 : 100;
  const budgetWait = budgetUntil - now;

  return (
    <section
      aria-label="Uploads"
      className="fixed right-4 bottom-4 z-40 w-[min(26rem,calc(100vw-2rem))] rounded-2xl border border-zinc-200 bg-white shadow-xl dark:border-zinc-800 dark:bg-zinc-900"
    >
      {interrupted > 0 && !snap.busy && (
        <div className="flex items-start gap-2 border-b border-zinc-200 p-3 text-sm dark:border-zinc-800">
          <p className="flex-1 text-zinc-700 dark:text-zinc-300">
            {interrupted} file{interrupted === 1 ? '' : 's'} from an earlier session didn&apos;t
            finish. Select them again to resume; files already saved are skipped.
          </p>
          <button
            type="button"
            aria-label="Dismiss"
            className="text-zinc-500 hover:text-zinc-900 dark:hover:text-white"
            onClick={() => void uploader.forgetInterrupted().then(() => setInterrupted(0))}
          >
            <X className="size-4" />
          </button>
        </div>
      )}
      {snap.items.length > 0 && (
        <div className="p-3">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-zinc-900 dark:text-white">
                {snap.busy
                  ? snap.paused
                    ? 'Paused'
                    : `Uploading ${t.finished} of ${t.count}`
                  : `${t.finished - t.failed} of ${t.count} saved`}
              </p>
              <p className="text-xs text-zinc-500">
                {formatBytes(t.uploaded)} of {formatBytes(t.total)}
                {snap.busy && !snap.paused && eta > 0 ? ` · about ${formatDuration(eta)} left` : ''}
                {t.saved > 0 ? ` · compression saved ${formatBytes(t.saved)}` : ''}
                {t.dupes ? ` · ${t.dupes} already in vault` : ''}
                {t.failed ? ` · ${t.failed} failed` : ''}
              </p>
            </div>
            {snap.busy &&
              (snap.paused ? (
                <PanelBtn label="Resume" onClick={() => uploader.resume()}>
                  <Play className="size-4" />
                </PanelBtn>
              ) : (
                <PanelBtn label="Pause" onClick={() => uploader.pause()}>
                  <Pause className="size-4" />
                </PanelBtn>
              ))}
            {snap.busy ? (
              <PanelBtn label="Cancel all" onClick={() => uploader.cancelAll()}>
                <X className="size-4" />
              </PanelBtn>
            ) : (
              <PanelBtn label="Close" onClick={() => uploader.clearFinished()}>
                <X className="size-4" />
              </PanelBtn>
            )}
            <PanelBtn label={open ? 'Hide details' : 'Show details'} onClick={() => setOpen(!open)}>
              {open ? <ChevronDown className="size-4" /> : <ChevronUp className="size-4" />}
            </PanelBtn>
          </div>
          <div
            className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
            role="progressbar"
            aria-valuenow={Math.round(pct)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="h-full bg-blue-600 transition-[width]" style={{ width: `${pct}%` }} />
          </div>
          {budgetWait > 1000 && snap.busy && (
            <p className="mt-2 text-xs text-amber-600">
              Pacing uploads to stay within GitHub&apos;s limits. Continuing in{' '}
              {formatDuration(budgetWait / 1000)}.
            </p>
          )}
          {open && (
            <ul className="mt-3 max-h-64 space-y-1 overflow-auto text-xs">
              {snap.items.map((i) => (
                <li key={i.key} className="flex items-center gap-2">
                  <span
                    className="min-w-0 flex-1 truncate text-zinc-800 dark:text-zinc-200"
                    title={i.name}
                  >
                    {i.name}
                  </span>
                  <span
                    className={
                      i.status === 'error'
                        ? 'text-red-600'
                        : i.status === 'done'
                          ? 'text-emerald-600'
                          : 'text-zinc-500'
                    }
                    title={i.error}
                  >
                    {i.status === 'uploading' && i.size
                      ? `${Math.round((i.uploaded / i.size) * 100)}%`
                      : i.status === 'error'
                        ? (i.error ?? LABEL.error)
                        : LABEL[i.status]}
                  </span>
                  {['queued', 'preparing', 'uploading'].includes(i.status) && (
                    <button
                      type="button"
                      aria-label={`Cancel ${i.name}`}
                      onClick={() => uploader.cancel(i.key)}
                      className="text-zinc-400 hover:text-zinc-900 dark:hover:text-white"
                    >
                      <X className="size-3.5" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function PanelBtn({
  label,
  children,
  onClick,
}: {
  label: string;
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="rounded-md p-1.5 text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
    >
      {children}
    </button>
  );
}
