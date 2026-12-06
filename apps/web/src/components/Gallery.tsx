/**
 * Virtualized gallery grid grouped by capture month (SPEC §9). Only visible rows are rendered,
 * so 50k items stay smooth; thumbnails decrypt as their rows scroll into view.
 */
import type { FileEntry } from '@repovault/core';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Check, Heart, Play } from 'lucide-react';
import { type RefObject, useLayoutEffect, useMemo, useState } from 'react';
import { monthLabel } from '../lib/format';
import type { VaultReader } from '../vault/reader';
import { Thumb } from './Thumb';

const TILE = 168;
const GAP = 4;
const HEADER = 44;

type Row = { kind: 'header'; label: string } | { kind: 'items'; items: FileEntry[] };

export const dateOf = (e: FileEntry) => e.capturedAt ?? e.uploadedAt;

function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setW(entry?.contentRect.width ?? 0));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

export function Gallery({
  entries,
  reader,
  scrollRef,
  selected,
  onOpen,
  onToggle,
}: {
  entries: FileEntry[];
  reader: VaultReader;
  scrollRef: RefObject<HTMLDivElement | null>;
  selected: ReadonlySet<string>;
  onOpen: (e: FileEntry) => void;
  onToggle: (e: FileEntry, range: boolean) => void;
}) {
  const width = useWidth(scrollRef) - 32; // px-4
  const cols = Math.max(2, Math.floor((width + GAP) / (TILE + GAP)));
  const tile = Math.floor((width - GAP * (cols - 1)) / cols);

  const rows = useMemo(() => {
    const out: Row[] = [];
    let month = '';
    let row: FileEntry[] = [];
    for (const e of entries) {
      const m = dateOf(e).slice(0, 7);
      if (m !== month) {
        if (row.length) out.push({ kind: 'items', items: row });
        row = [];
        month = m;
        out.push({ kind: 'header', label: monthLabel(m) });
      }
      row.push(e);
      if (row.length === cols) {
        out.push({ kind: 'items', items: row });
        row = [];
      }
    }
    if (row.length) out.push({ kind: 'items', items: row });
    return out;
  }, [entries, cols]);

  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (rows[i]?.kind === 'header' ? HEADER : tile + GAP),
    overscan: 4,
  });

  const selecting = selected.size > 0;

  return (
    <div className="relative px-4" style={{ height: v.getTotalSize() }}>
      {v.getVirtualItems().map((vr) => {
        const row = rows[vr.index];
        if (!row) return null;
        return (
          <div
            key={vr.key}
            className="absolute inset-x-4"
            style={{ top: vr.start, height: vr.size }}
          >
            {row.kind === 'header' ? (
              <h2 className="pt-4 pb-2 text-sm font-semibold text-zinc-700 dark:text-zinc-300">
                {row.label}
              </h2>
            ) : (
              <div className="flex" style={{ gap: GAP }}>
                {row.items.map((e) => {
                  const isSel = selected.has(e.id);
                  return (
                    <div
                      key={e.id}
                      className={`group relative overflow-hidden rounded-md bg-zinc-100 dark:bg-zinc-800 ${isSel ? 'ring-4 ring-blue-500 ring-inset' : ''}`}
                      style={{ width: tile, height: tile }}
                    >
                      <button
                        type="button"
                        className="block size-full cursor-pointer"
                        title={e.name}
                        onClick={(ev) => (selecting ? onToggle(e, ev.shiftKey) : onOpen(e))}
                      >
                        <Thumb e={e} reader={reader} />
                      </button>
                      <button
                        type="button"
                        aria-label={isSel ? `Deselect ${e.name}` : `Select ${e.name}`}
                        onClick={(ev) => onToggle(e, ev.shiftKey)}
                        className={`absolute top-1.5 left-1.5 flex size-6 items-center justify-center rounded-full border-2 border-white shadow transition-opacity ${isSel ? 'bg-blue-500 opacity-100' : 'bg-black/20 opacity-0 group-hover:opacity-100 focus-visible:opacity-100'} ${selecting ? 'opacity-100' : ''}`}
                      >
                        {isSel && <Check aria-hidden className="size-4 text-white" />}
                      </button>
                      {e.favorite && (
                        <Heart
                          aria-label="Favorite"
                          className="pointer-events-none absolute right-1.5 bottom-1.5 size-4 fill-white text-white drop-shadow"
                        />
                      )}
                      {e.kind === 'video' && (
                        <span className="pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-1 rounded bg-black/50 px-1.5 py-0.5 text-[11px] text-white">
                          <Play aria-hidden className="size-3 fill-white" />
                          {e.durationSec ? fmtDur(e.durationSec) : ''}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function fmtDur(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}
