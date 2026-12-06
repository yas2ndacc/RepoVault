/**
 * Page side of SW streaming (see src/sw.ts). Hands out unguessable `/stream/<token>/<name>` URLs
 * for files of the unlocked vault and answers the SW's chunk requests by decrypting locally.
 * Tokens die on lock (dispose), so a stale URL only ever gets 401.
 */
import { type FileEntry, toHex } from '@repovault/core';
import type { VaultReader } from './reader';

type Msg = { type: 'rv-stream'; op: 'meta' | 'chunk'; token: string; index?: number };

let active: StreamServer | null = null;
let listening = false;

function activate(s: StreamServer | null): void {
  active = s;
}

/** Install once at startup: answers "locked" while no vault is open. */
export function listenForStreams(): void {
  if (listening || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  listening = true;
  navigator.serviceWorker.addEventListener('message', (ev: MessageEvent<Msg>) => {
    const port = ev.ports[0];
    if (ev.data?.type !== 'rv-stream' || !port) return;
    if (!active) return port.postMessage({ ok: false, error: 'locked' });
    void active.handle(ev.data, port);
  });
}

export class StreamServer {
  private tokens = new Map<string, FileEntry>();

  constructor(private readonly reader: VaultReader) {
    activate(this);
  }

  /** A stream URL, or null when no Service Worker controls the page (caller falls back to a blob). */
  url(e: FileEntry, download = false): string | null {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker?.controller) return null;
    const token = toHex(crypto.getRandomValues(new Uint8Array(16)));
    this.tokens.set(token, e);
    return `/stream/${token}/${encodeURIComponent(e.name)}${download ? '?dl=1' : ''}`;
  }

  async handle(m: Msg, port: MessagePort): Promise<void> {
    const e = this.tokens.get(m.token);
    if (!e) return port.postMessage({ ok: false, error: 'unknown' });
    try {
      if (m.op === 'meta') {
        port.postMessage({
          ok: true,
          meta: {
            size: e.size,
            mime: e.mime,
            name: e.name,
            chunkSize: e.chunkSize,
            count: e.chunks.length,
          },
        });
        return;
      }
      const index = m.index ?? 0;
      const bytes = await this.reader.chunk(e, index);
      const buf = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      port.postMessage({ ok: true, bytes: buf }, [buf]);
      if (index + 1 < e.chunks.length) void this.reader.prefetch(e, index + 1);
    } catch (err) {
      port.postMessage({ ok: false, error: err instanceof Error ? err.message : 'failed' });
    }
  }

  dispose(): void {
    this.tokens.clear();
    if (active === this) activate(null);
  }
}
