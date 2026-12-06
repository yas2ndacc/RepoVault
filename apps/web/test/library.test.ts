import { utf8 } from '@repovault/core';
import { describe, expect, it } from 'vitest';
import { MemoryBlobCache, MemoryJobStore } from '../src/vault/cache';
import * as lib from '../src/vault/library';
import { encryptChunk, sha256File } from '../src/vault/media';
import { VaultReader } from '../src/vault/reader';
import { Uploader } from '../src/vault/uploader';
import { freshVault } from './helpers';

async function withFiles(n = 3) {
  const v = await freshVault();
  const manifest = await v.open();
  const up = new Uploader({
    gh: v.client,
    owner: 'octo',
    unlocked: v.created.unlocked,
    manifest,
    media: { sha256: sha256File, analyze: async (f) => ({ thumb: utf8(`t:${f.name}`) }) },
    encryptor: { encrypt: encryptChunk },
    jobs: new MemoryJobStore(),
  });
  await up.add(
    Array.from(
      { length: n },
      (_, i) => new File([utf8(`file number ${i}`)], `f${i}.txt`, { type: 'text/plain' }),
    ),
  );
  await up.drain();
  const ctx = {
    manifest,
    gh: v.client,
    owner: 'octo',
    now: () => new Date('2027-01-01T12:00:00Z'),
  };
  const ids = manifest
    .all()
    .map((e) => e.id)
    .sort();
  return { ...v, manifest, ctx, ids };
}

describe('library actions', () => {
  it('favorite, trash and restore persist and show up on another device', async () => {
    const { ctx, ids, open } = await withFiles();
    await lib.setFavorite(ctx, [ids[0]!], true);
    await lib.moveToTrash(ctx, [ids[1]!]);
    const other = await open();
    expect(other.get(ids[0]!)?.favorite).toBe(true);
    expect(other.get(ids[1]!)?.deletedAt).toBe('2027-01-01T12:00:00.000Z');
    expect(lib.trashed(other).map((e) => e.id)).toEqual([ids[1]]);
    await lib.restore(ctx, [ids[1]!]);
    expect((await open()).get(ids[1]!)?.deletedAt).toBeUndefined();
  });

  it('purge removes the data objects first, then tombstones without the name', async () => {
    const { ctx, ids, gh, manifest } = await withFiles();
    const target = manifest.get(ids[0]!)!;
    const before = gh.paths('repovault-data-0001');
    await lib.moveToTrash(ctx, [target.id]);
    await lib.emptyTrash(ctx);
    const after = gh.paths('repovault-data-0001');
    expect(before.filter((p) => !after.includes(p))).toEqual(target.chunks.map((c) => c.path));
    expect(manifest.get(target.id)).toMatchObject({
      purgedAt: '2027-01-01T12:00:00.000Z',
      name: '',
      chunks: [],
    });
    expect(manifest.all().map((e) => e.id)).not.toContain(target.id);
    expect(lib.stats(manifest)).toMatchObject({ files: 2, trashCount: 0 });
  });

  it('purges only trash older than 30 days', async () => {
    const { ctx, ids, manifest } = await withFiles();
    await lib.moveToTrash({ ...ctx, now: () => new Date('2026-11-01T00:00:00Z') }, [ids[0]!]);
    await lib.moveToTrash(ctx, [ids[1]!]);
    await lib.purgeExpired(ctx);
    expect(manifest.get(ids[0]!)?.purgedAt).toBeDefined();
    expect(manifest.get(ids[1]!)?.purgedAt).toBeUndefined();
    await lib.purge(ctx, []); // no-op
  });

  it('albums: create, add, remove, rename, delete', async () => {
    const { ctx, ids, manifest, open } = await withFiles();
    const album = await lib.createAlbum(ctx, '  Goa trip ');
    await lib.addToAlbum(ctx, ids, album);
    await lib.addToAlbum(ctx, [ids[0]!], album); // idempotent
    await lib.removeFromAlbum(ctx, [ids[2]!], album);
    await lib.renameAlbum(ctx, album, 'Goa 2026');
    const other = await open();
    expect(lib.liveAlbums(other)).toMatchObject([{ id: album, name: 'Goa 2026' }]);
    expect(
      other
        .all()
        .filter((e) => e.albumIds.includes(album))
        .map((e) => e.id)
        .sort(),
    ).toEqual([ids[0], ids[1]]);
    await lib.deleteAlbum(ctx, album);
    expect(lib.liveAlbums(manifest)).toEqual([]);
  });

  it('stats count files, kinds and compression savings', async () => {
    const { manifest } = await withFiles(2);
    const s = lib.stats(manifest);
    expect(s).toMatchObject({ files: 2, photos: 0, videos: 0, trashCount: 0 });
    expect(s.storedBytes).toBeGreaterThan(0);
  });
});

describe('clock skew', () => {
  it('an edit from a device whose clock is behind still wins', async () => {
    const { ctx, ids, manifest } = await withFiles(1);
    await lib.setFavorite({ ...ctx, now: () => new Date('2000-01-01T00:00:00Z') }, ids, true);
    expect(manifest.get(ids[0]!)?.favorite).toBe(true);
    expect(lib.after('2026-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')).toBe(
      '2026-01-01T00:00:00.001Z',
    );
    expect(lib.after('garbage', '2025-01-01T00:00:00.000Z')).toBe('2025-01-01T00:00:00.000Z');
  });
});

describe('VaultReader', () => {
  it('decrypts thumbnails and originals, reusing the cache', async () => {
    const { client, created, manifest, gh } = await withFiles(1);
    const cache = new MemoryBlobCache();
    const r = new VaultReader(client, 'octo', created.unlocked, cache);
    const e = manifest.all()[0]!;
    const url = await r.imageUrl(e);
    expect(url).toMatch(/^blob:/);
    expect(await r.imageUrl(e)).toBe(url);
    expect(await r.imageUrl(e, 'preview')).toBeNull();
    const progress: number[] = [];
    const blob = await r.original(e, (d) => progress.push(d));
    expect(await blob.text()).toBe('file number 0');
    expect(blob.type).toBe('text/plain');
    expect(progress.at(-1)).toBe(e.size);
    expect(await r.originalUrl(e)).toMatch(/^blob:/);
    r.dispose();
    gh.log.length = 0;
    const r2 = new VaultReader(client, 'octo', created.unlocked, cache);
    await r2.original(e);
    expect(gh.log).toEqual([]); // served from the encrypted cache
  });
});
