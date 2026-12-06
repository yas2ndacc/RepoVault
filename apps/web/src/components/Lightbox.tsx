/**
 * Full-screen viewer (SPEC §9): shows the preview (or thumbnail) immediately, the original on
 * zoom. Videos and other files load the original on demand. Everything is decrypted locally.
 */
import type { FileEntry } from '@repovault/core';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Heart,
  Loader2,
  Trash2,
  X,
  ZoomIn,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { formatBytes } from '../lib/format';
import type { VaultReader } from '../vault/reader';
import type { StreamServer } from '../vault/streams';
import { KindIcon } from './Thumb';

/** Stream through the Service Worker (flat memory, any size); fall back to an in-memory blob. */
export async function download(
  reader: VaultReader,
  e: FileEntry,
  streams?: StreamServer,
): Promise<void> {
  const url = streams?.url(e, true) ?? (await reader.originalUrl(e));
  const a = document.createElement('a');
  a.href = url;
  a.download = e.name;
  a.click();
}

export function Lightbox({
  entry: e,
  reader,
  streams,
  onClose,
  onPrev,
  onNext,
  onFavorite,
  onTrash,
}: {
  entry: FileEntry;
  reader: VaultReader;
  streams: StreamServer;
  onClose: () => void;
  onPrev: (() => void) | null;
  onNext: (() => void) | null;
  onFavorite: () => void;
  onTrash: () => void;
}) {
  const [quick, setQuick] = useState<string | null>(null);
  const [full, setFull] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The parent keys this component by file id, so state starts fresh for each file.
  useEffect(() => {
    let live = true;
    void (async () => {
      const u =
        (await reader.imageUrl(e, 'preview').catch(() => null)) ??
        (await reader.imageUrl(e).catch(() => null));
      if (!live) return;
      setQuick(u);
      // Small images: just show the original (no visible quality step).
      if (e.kind === 'image' && !e.preview && e.size < 2 * 1024 * 1024) {
        const full = await reader.originalUrl(e).catch(() => null);
        if (live) setFull(full);
      }
    })();
    return () => {
      live = false;
    };
  }, [e, reader]);

  const loadOriginal = useCallback(async () => {
    if (full || progress !== null) return;
    if (e.kind === 'video' || e.kind === 'audio') {
      const streamed = streams.url(e);
      if (streamed) return setFull(streamed); // seekable stream, decrypted chunk by chunk
    }
    setProgress(0);
    try {
      const u = await reader.originalUrl(e, (d, t) => setProgress(t ? d / t : 1));
      setFull(u);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the file');
    } finally {
      setProgress(null);
    }
  }, [e, reader, streams, full, progress]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
      else if (ev.key === 'ArrowLeft') onPrev?.();
      else if (ev.key === 'ArrowRight') onNext?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, onPrev, onNext]);

  const shown = full ?? quick;
  const busy = progress !== null;

  return (
    <div
      role="dialog"
      aria-modal
      aria-label={e.name}
      className="fixed inset-0 z-50 flex flex-col bg-black/95 text-white"
    >
      <div className="flex items-center gap-2 p-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{e.name}</p>
          <p className="text-xs text-zinc-400">
            {formatBytes(e.size)}
            {e.width && e.height ? ` · ${e.width}×${e.height}` : ''}
            {e.capturedAt ? ` · ${new Date(e.capturedAt).toLocaleString()}` : ''}
          </p>
        </div>
        {e.kind === 'image' && !full && (
          <IconBtn label="View original" onClick={() => void loadOriginal()} disabled={busy}>
            <ZoomIn className="size-5" />
          </IconBtn>
        )}
        <IconBtn label={e.favorite ? 'Unfavorite' : 'Favorite'} onClick={onFavorite}>
          <Heart className={`size-5 ${e.favorite ? 'fill-white' : ''}`} />
        </IconBtn>
        <IconBtn
          label="Download original"
          onClick={() => void download(reader, e, streams).catch(() => setError('Download failed'))}
        >
          <Download className="size-5" />
        </IconBtn>
        <IconBtn label="Move to trash" onClick={onTrash}>
          <Trash2 className="size-5" />
        </IconBtn>
        <IconBtn label="Close" onClick={onClose}>
          <X className="size-5" />
        </IconBtn>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center">
        {onPrev && (
          <button
            type="button"
            aria-label="Previous"
            onClick={onPrev}
            className="absolute left-2 z-10 rounded-full bg-white/10 p-2 hover:bg-white/20"
          >
            <ChevronLeft className="size-6" />
          </button>
        )}
        {e.kind === 'video' ? (
          full ? (
            <video src={full} controls autoPlay className="max-h-full max-w-full" />
          ) : (
            <button
              type="button"
              onClick={() => void loadOriginal()}
              className="relative"
              disabled={busy}
            >
              {quick ? (
                <img src={quick} alt="" className="max-h-[80dvh] max-w-full opacity-70" />
              ) : (
                <KindIcon e={e} className="size-24 text-zinc-500" />
              )}
              <span className="absolute inset-0 flex items-center justify-center text-sm">
                {busy ? '' : '▶ Decrypt and play'}
              </span>
            </button>
          )
        ) : e.kind === 'audio' && full ? (
          <audio src={full} controls autoPlay />
        ) : shown && (e.kind === 'image' || quick) ? (
          <img
            src={shown}
            alt={e.name}
            onClick={() => void loadOriginal()}
            className={`max-h-full max-w-full object-contain ${full ? '' : 'cursor-zoom-in'}`}
          />
        ) : (
          <div className="flex flex-col items-center gap-4 text-zinc-400">
            <KindIcon e={e} className="size-20" />
            {e.kind === 'audio' ? (
              <button
                type="button"
                className="rounded-lg bg-white/10 px-4 py-2 text-sm text-white hover:bg-white/20"
                onClick={() => void loadOriginal()}
              >
                Decrypt and play
              </button>
            ) : (
              <button
                type="button"
                className="rounded-lg bg-white/10 px-4 py-2 text-sm text-white hover:bg-white/20"
                onClick={() => void download(reader, e, streams)}
              >
                Download to open
              </button>
            )}
          </div>
        )}
        {busy && (
          <div className="absolute bottom-6 flex items-center gap-2 rounded-full bg-black/70 px-4 py-2 text-sm">
            <Loader2 className="size-4 animate-spin" /> Decrypting…{' '}
            {Math.round((progress ?? 0) * 100)}%
          </div>
        )}
        {error && (
          <div className="absolute bottom-6 rounded-lg bg-red-600 px-4 py-2 text-sm">{error}</div>
        )}
        {onNext && (
          <button
            type="button"
            aria-label="Next"
            onClick={onNext}
            className="absolute right-2 z-10 rounded-full bg-white/10 p-2 hover:bg-white/20"
          >
            <ChevronRight className="size-6" />
          </button>
        )}
      </div>
    </div>
  );
}

function IconBtn({
  label,
  children,
  ...p
}: {
  label: string;
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...p}
      className="rounded-lg p-2 hover:bg-white/10 disabled:opacity-40"
    >
      {children}
    </button>
  );
}
