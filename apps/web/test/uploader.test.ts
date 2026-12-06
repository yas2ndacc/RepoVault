import {
  type FileEntry,
  type UnlockedVault,
  concat,
  decryptChunk,
  fileKey,
  openPackRecord,
  thumbKey,
  utf8,
} from '@repovault/core';
import type { GitHubClient } from '@repovault/github';
import { describe, expect, it } from 'vitest';
import { MemoryJobStore } from '../src/vault/cache';
import type { ManifestStore } from '../src/vault/manifest-store';
import { encryptChunk, sha256File } from '../src/vault/media';
import { type MediaProcessor, Uploader } from '../src/vault/uploader';
import { freshVault } from './helpers';

const JPEG = (n: number) =>
  new File(
    [new Uint8Array([0xff, 0xd8, 0xff, 0xe0, n & 255, n >> 8, ...utf8(`photo ${n}`)])],
    `IMG_${n}.jpg`,
    { type: 'image/jpeg', lastModified: 1_700_000_000_000 + n },
  );

const media: MediaProcessor = {
  sha256: sha256File,
  analyze: async (file, c) =>
    c.kind === 'image'
      ? {
          width: 4000,
          height: 3000,
          capturedAt: '2024-07-01T12:00:00.000Z',
          thumb: utf8(`thumb of ${file.name}`),
        }
      : {},
};

async function setup(opts: { jobs?: MemoryJobStore } = {}) {
  const v = await freshVault();
  const manifest = await v.open();
  const jobs = opts.jobs ?? new MemoryJobStore();
  const make = (m: ManifestStore = manifest) =>
    new Uploader({
      gh: v.client,
      owner: 'octo',
      unlocked: v.created.unlocked,
      manifest: m,
      media,
      encryptor: { encrypt: encryptChunk },
      jobs,
      batch: { files: 20, bytes: 64 * 1024 * 1024, ms: 60_000 },
    });
  return { ...v, manifest, jobs, up: make(), make };
}

async function readBack(
  client: GitHubClient,
  unlocked: UnlockedVault,
  e: FileEntry,
): Promise<Uint8Array> {
  const key = await fileKey(unlocked.dek, e.id);
  const parts: Uint8Array[] = [];
  for (const c of e.chunks) {
    const bytes = await client.getBlob('octo', c.shard, c.blobSha);
    parts.push(
      await decryptChunk(bytes, c.i, {
        key,
        fileId: e.id,
        total: e.chunks.length,
        compression: e.transform.compression,
        codecs: [
          (await import('@repovault/core')).gzipCodec,
          (await import('../src/vault/zstd')).lazyZstd,
        ],
      }),
    );
  }
  return concat(...parts);
}

describe('Uploader', () => {
  it('uploads 25 photos in two batches: chunks + one thumbnail pack per batch, then the manifest', async () => {
    const { gh, client, created, manifest, up } = await setup();
    const files = Array.from({ length: 25 }, (_, i) => JPEG(i));
    const dataCommits = gh.commitCount('repovault-data-0001');
    await up.add(files);
    await up.drain();

    const snap = up.snapshot();
    expect(snap.items.map((i) => i.status)).toEqual(Array(25).fill('done'));
    expect(gh.commitCount('repovault-data-0001')).toBe(dataCommits + 2);
    const paths = gh.paths('repovault-data-0001');
    expect(paths.filter((p) => p.startsWith('c/'))).toHaveLength(25);
    expect(paths.filter((p) => p.startsWith('t/'))).toHaveLength(2);

    const entries = manifest.all();
    expect(entries).toHaveLength(25);
    const e = entries.find((x) => x.name === 'IMG_3.jpg')!;
    expect(e).toMatchObject({
      kind: 'image',
      mime: 'image/jpeg',
      width: 4000,
      capturedAt: '2024-07-01T12:00:00.000Z',
    });
    expect(await readBack(client, created.unlocked, e)).toEqual(
      new Uint8Array(await files[3]!.arrayBuffer()),
    );

    const pack = await client.getBlob('octo', e.thumb!.shard, e.thumb!.packSha);
    const thumb = await openPackRecord(
      pack,
      { fileId: e.id, kind: 'thumb', offset: e.thumb!.offset, length: e.thumb!.length },
      await thumbKey(created.unlocked.dek, e.id),
    );
    expect(new TextDecoder().decode(thumb)).toBe('thumb of IMG_3.jpg');

    // nothing in the data repo reveals names
    for (const p of paths) expect(p).not.toMatch(/IMG|jpg/);
    expect(manifest.getRoot().shards[0]!.bytesUsed).toBeGreaterThan(0);
  });

  it('skips duplicates by content hash, within a selection and against the vault', async () => {
    const { up, manifest } = await setup();
    await up.add([JPEG(1), JPEG(1), JPEG(2)]);
    await up.drain();
    expect(
      up
        .snapshot()
        .items.map((i) => i.status)
        .sort(),
    ).toEqual(['done', 'done', 'duplicate']);
    await up.add([JPEG(2)]);
    await up.drain();
    expect(up.snapshot().items.at(-1)!.status).toBe('duplicate');
    expect(manifest.all()).toHaveLength(2);
  });

  it('splits large files into chunks and compresses compressible types honestly', async () => {
    const { up, manifest, client, created } = await setup();
    const big = new File(
      [crypto.getRandomValues(new Uint8Array(60_000)), new Uint8Array(9 * 1024 * 1024 - 60_000)],
      'big.bin',
    );
    const csv = new File([utf8('id,name,value\n' + '1,alpha,42\n'.repeat(20_000))], 'data.csv', {
      type: 'text/csv',
    });
    await up.add([big, csv]);
    await up.drain();
    const b = manifest.all().find((e) => e.name === 'big.bin')!;
    expect(b.chunks.map((c) => c.plainSize)).toEqual([8 * 1024 * 1024, 1024 * 1024]);
    expect(await readBack(client, created.unlocked, b)).toEqual(
      new Uint8Array(await big.arrayBuffer()),
    );
    const c = manifest.all().find((e) => e.name === 'data.csv')!;
    expect(c.transform.compression).toBe('zstd');
    expect(c.chunks[0]!.compressed).toBe(true);
    expect(c.chunks[0]!.encSize).toBeLessThan(c.size / 10);
    expect(new TextDecoder().decode(await readBack(client, created.unlocked, c))).toBe(
      await csv.text(),
    );
  });

  it('pause holds uploads; resume continues; cancel drops a file', async () => {
    const { up, manifest } = await setup();
    up.pause();
    await up.add([JPEG(10), JPEG(11), JPEG(12)]);
    await new Promise((r) => setTimeout(r, 50));
    expect(manifest.all()).toHaveLength(0);
    expect(up.snapshot().paused).toBe(true);
    up.cancel(up.snapshot().items[1]!.key);
    up.resume();
    await up.drain();
    expect(up.snapshot().items.map((i) => i.status)).toEqual(['done', 'cancelled', 'done']);
    expect(
      manifest
        .all()
        .map((e) => e.name)
        .sort(),
    ).toEqual(['IMG_10.jpg', 'IMG_12.jpg']);
  });

  it('resume after a reload: remembers interrupted files and skips the ones already committed', async () => {
    const jobs = new MemoryJobStore();
    const { manifest, make } = await setup({ jobs });
    const first = make();
    const files = Array.from({ length: 6 }, (_, i) => JPEG(100 + i));
    await first.add(files.slice(0, 3));
    await first.drain();
    // simulate: 3 more were queued when the tab died
    await jobs.add(['fp-a', 'fp-b', 'fp-c']);
    const second = make();
    expect(await second.interrupted()).toBe(3);
    await second.add(files); // user re-selects all 6
    await second.drain();
    expect(second.snapshot().items.map((i) => i.status)).toEqual([
      'duplicate',
      'duplicate',
      'duplicate',
      'done',
      'done',
      'done',
    ]);
    expect(manifest.all()).toHaveLength(6);
    await second.forgetInterrupted();
    expect(await second.interrupted()).toBe(0);
  });

  it('two tabs uploading at once both end up in the manifest', async () => {
    const { make, open } = await setup();
    const tabA = make(await open());
    const tabB = make(await open());
    await Promise.all([
      tabA.add(Array.from({ length: 8 }, (_, i) => JPEG(200 + i))),
      tabB.add(Array.from({ length: 8 }, (_, i) => JPEG(300 + i))),
    ]);
    await Promise.all([tabA.drain(), tabB.drain()]);
    const fresh = await open();
    expect(fresh.all()).toHaveLength(16);
  });

  it('rejects files above the size limit and reports commit failures per file', async () => {
    const v = await freshVault();
    const manifest = await v.open();
    const up = new Uploader({
      gh: v.client,
      owner: 'octo',
      unlocked: v.created.unlocked,
      manifest,
      media,
      encryptor: { encrypt: encryptChunk },
      jobs: new MemoryJobStore(),
      maxFileSize: 5,
    });
    await up.add([JPEG(1)]);
    expect(up.snapshot().items[0]).toMatchObject({ status: 'error' });
    const up2 = new Uploader({
      gh: v.client,
      owner: 'octo',
      unlocked: v.created.unlocked,
      manifest,
      media,
      encryptor: { encrypt: encryptChunk },
      jobs: new MemoryJobStore(),
    });
    v.gh.intercept = (method, path) =>
      method === 'PATCH' && path.includes('data')
        ? new Response('{"message":"x"}', { status: 500 })
        : null;
    await up2.add([JPEG(2)]);
    await up2.drain();
    expect(up2.snapshot().items[0]).toMatchObject({ status: 'error' });
    expect(manifest.all()).toHaveLength(0); // data never committed → no manifest entry
  });
});

describe('shard rollover', () => {
  it('seals a full shard and continues in a new data repo, once, with parallel files', async () => {
    const v = await freshVault();
    const manifest = await v.open();
    await manifest.edit([], (r) => ({ ...r, settings: { ...r.settings, shardCapBytes: 100 } }));
    const { createDataShard } = await import('../src/vault/service');
    const up = new Uploader({
      gh: v.client,
      owner: 'octo',
      unlocked: v.created.unlocked,
      manifest,
      media,
      encryptor: { encrypt: encryptChunk },
      jobs: new MemoryJobStore(),
      createShard: (n) => createDataShard(v.client, { owner: 'octo', prefix: 'repovault' }, n),
    });
    const file = (n: number) => new File([crypto.getRandomValues(new Uint8Array(60))], `f${n}.bin`);
    await up.add([file(1), file(2), file(3), file(4), file(5)]);
    await up.drain();
    expect(up.snapshot().items.map((i) => i.status)).toEqual(Array(5).fill('done'));
    const shards = manifest.getRoot().shards;
    // 60 B each, cap 100 → one file per shard (the second never fits next to the first)
    expect(shards.map((s) => [s.id, s.sealed])).toEqual([
      ['0001', true],
      ['0002', true],
      ['0003', true],
      ['0004', true],
      ['0005', false],
    ]);
    for (const e of manifest.all()) {
      const repo = e.chunks[0]!.shard;
      expect(v.gh.paths(repo)).toContain(e.chunks[0]!.path);
      expect(v.gh.paths(repo)).toContain('README.md');
    }
    const other = await v.open();
    expect(other.getRoot().shards).toHaveLength(5);
  });

  it('a file larger than the cap goes alone into a fresh shard', async () => {
    const v = await freshVault();
    const manifest = await v.open();
    await manifest.edit([], (r) => ({ ...r, settings: { ...r.settings, shardCapBytes: 50 } }));
    const { createDataShard } = await import('../src/vault/service');
    const up = new Uploader({
      gh: v.client,
      owner: 'octo',
      unlocked: v.created.unlocked,
      manifest,
      media,
      encryptor: { encrypt: encryptChunk },
      jobs: new MemoryJobStore(),
      createShard: (n) => createDataShard(v.client, { owner: 'octo', prefix: 'repovault' }, n),
    });
    await up.add([new File([new Uint8Array(200).fill(7)], 'big.bin')]);
    await up.drain();
    expect(manifest.getRoot().shards.map((s) => s.sealed)).toEqual([false]); // empty shard takes it
  });
});

describe('Space Saver', () => {
  it('stores photos as AVIF when on, records the lossy transform and keeps dedupe on the original', async () => {
    const v = await freshVault();
    const manifest = await v.open();
    await manifest.edit([], (r) => ({ ...r, settings: { ...r.settings, spaceSaver: true } }));
    const avifBytes = utf8('AVIF!'); // stands in for the encoder output
    const up = new Uploader({
      gh: v.client,
      owner: 'octo',
      unlocked: v.created.unlocked,
      manifest,
      media: { ...media, toAvif: async () => avifBytes },
      encryptor: { encrypt: encryptChunk },
      jobs: new MemoryJobStore(),
    });
    const photo = JPEG(77);
    const doc = new File([utf8('not an image at all')], 'notes.md', { type: 'text/markdown' });
    await up.add([photo, doc]);
    await up.drain();
    const e = manifest.all().find((x) => x.kind === 'image')!;
    expect(e).toMatchObject({
      name: 'IMG_77.avif',
      mime: 'image/avif',
      size: avifBytes.length,
      transform: {
        compression: 'none',
        lossy: { from: 'image/jpeg', to: 'image/avif', quality: 65 },
      },
    });
    expect(await readBack(v.client, v.created.unlocked, e)).toEqual(avifBytes);
    expect(manifest.all().find((x) => x.name === 'notes.md')!.transform.lossy).toBeUndefined();
    await up.add([JPEG(77)]); // same original again → duplicate
    await up.drain();
    expect(up.snapshot().items.at(-1)!.status).toBe('duplicate');
  });

  it('keeps the original when AVIF is not smaller', async () => {
    const v = await freshVault();
    const manifest = await v.open();
    await manifest.edit([], (r) => ({ ...r, settings: { ...r.settings, spaceSaver: true } }));
    const up = new Uploader({
      gh: v.client,
      owner: 'octo',
      unlocked: v.created.unlocked,
      manifest,
      media: { ...media, toAvif: async () => new Uint8Array(10_000) },
      encryptor: { encrypt: encryptChunk },
      jobs: new MemoryJobStore(),
    });
    await up.add([JPEG(78)]);
    await up.drain();
    expect(manifest.all()[0]).toMatchObject({ name: 'IMG_78.jpg', mime: 'image/jpeg' });
  });
});
