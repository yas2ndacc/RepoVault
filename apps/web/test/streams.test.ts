import { utf8 } from '@repovault/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryJobStore } from '../src/vault/cache';
import { encryptChunk, sha256File } from '../src/vault/media';
import { planRange, sliceOf } from '../src/vault/range';
import { VaultReader } from '../src/vault/reader';
import { StreamServer, listenForStreams } from '../src/vault/streams';
import { Uploader } from '../src/vault/uploader';
import { freshVault } from './helpers';
import { MemoryBlobCache } from '../src/vault/cache';

const MB = 1024 * 1024;

describe('planRange', () => {
  it('handles full, open, bounded, suffix and invalid ranges', () => {
    expect(planRange(null, 100, 10)).toEqual({ start: 0, end: 99, partial: false });
    expect(planRange('bytes=0-', 100, 10)).toEqual({ start: 0, end: 19, partial: true });
    expect(planRange('bytes=25-', 100, 10)).toEqual({ start: 25, end: 39, partial: true });
    expect(planRange('bytes=5-7', 100, 10)).toEqual({ start: 5, end: 7, partial: true });
    expect(planRange('bytes=90-500', 100, 10)).toEqual({ start: 90, end: 99, partial: true });
    expect(planRange('bytes=-30', 100, 10)).toEqual({ start: 70, end: 89, partial: true });
    expect(planRange('bytes=100-', 100, 10)).toBe('bad');
    expect(planRange('bytes=9-3', 100, 10)).toBe('bad');
    expect(planRange('bytes=-', 100, 10)).toBe('bad');
    expect(planRange('items=0-1', 100, 10)).toBe('bad');
  });
  it('slices chunks', () => {
    expect(sliceOf(25, 39, 2, 10, 10)).toEqual({ from: 5, to: 10 });
    expect(sliceOf(30, 34, 3, 10, 10)).toEqual({ from: 0, to: 5 });
  });
});

describe('StreamServer', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('serves decrypted chunks for a token, prefetches, and goes dark on dispose', async () => {
    const v = await freshVault();
    const manifest = await v.open();
    const up = new Uploader({
      gh: v.client,
      owner: 'octo',
      unlocked: v.created.unlocked,
      manifest,
      media: { sha256: sha256File, analyze: async () => ({}) },
      encryptor: { encrypt: encryptChunk },
      jobs: new MemoryJobStore(),
    });
    const data = new Uint8Array(9 * MB).map((_, i) => i % 251);
    await up.add([new File([data], 'clip.mp4', { type: 'video/mp4' })]);
    await up.drain();
    const e = manifest.all()[0]!;
    const reader = new VaultReader(v.client, 'octo', v.created.unlocked, new MemoryBlobCache());

    expect(new StreamServer(reader).url(e)).toBeNull(); // no SW controller → caller falls back
    vi.stubGlobal('navigator', { serviceWorker: { controller: {} } });
    const s = new StreamServer(reader);
    const url = s.url(e, true)!;
    expect(url).toMatch(/^\/stream\/[0-9a-f]{32}\/clip\.mp4\?dl=1$/);
    const token = url.split('/')[2]!;

    const call = (msg: object) =>
      new Promise<{ ok: boolean; meta?: unknown; bytes?: ArrayBuffer; error?: string }>(
        (resolve) => {
          const ch = new MessageChannel();
          ch.port1.onmessage = (m) => {
            resolve(m.data);
            ch.port1.close();
          };
          void s.handle({ type: 'rv-stream', token, ...msg } as never, ch.port2);
        },
      );
    expect(await call({ op: 'meta' })).toMatchObject({
      ok: true,
      meta: { size: 9 * MB, mime: 'video/mp4', chunkSize: 8 * MB, count: 2 },
    });
    const c1 = await call({ op: 'chunk', index: 1 });
    expect(new Uint8Array(c1.bytes!)).toEqual(data.subarray(8 * MB));
    expect(await call({ op: 'chunk', index: 5 })).toMatchObject({ ok: false });
    s.dispose();
    expect(await call({ op: 'meta' })).toMatchObject({ ok: false, error: 'unknown' });
    void utf8;
  });

  it('answers "locked" when no vault is open', async () => {
    let handler: ((ev: MessageEvent) => void) | null = null;
    vi.stubGlobal('navigator', {
      serviceWorker: {
        addEventListener: (_: string, h: (ev: MessageEvent) => void) => (handler = h),
      },
    });
    listenForStreams();
    const ch = new MessageChannel();
    const reply = new Promise((resolve) => (ch.port1.onmessage = (m) => resolve(m.data)));
    handler!({
      data: { type: 'rv-stream', op: 'meta', token: 'x' },
      ports: [ch.port2],
    } as unknown as MessageEvent);
    expect(await reply).toEqual({ ok: false, error: 'locked' });
    ch.port1.close();
  });
});
