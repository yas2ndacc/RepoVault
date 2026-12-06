/**
 * Cross-compatibility fixture (SPEC §12 Phase 6): builds a real vault with the app's own code on
 * FakeGitHub and, when RV_FIXTURE_OUT is set, writes the repos to disk as "clones" plus the
 * expected plaintext hashes. CI then runs tools/decrypt-py on them (tests/test_e2e.py).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { utf8 } from '@repovault/core';
import { describe, expect, it } from 'vitest';
import { MemoryJobStore } from '../src/vault/cache';
import * as lib from '../src/vault/library';
import { encryptChunk, sha256File } from '../src/vault/media';
import { createDataShard } from '../src/vault/service';
import { Uploader } from '../src/vault/uploader';
import { PASS, freshVault } from './helpers';

const OUT = process.env.RV_FIXTURE_OUT;

async function sha(b: Uint8Array) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array(b))).toString('hex');
}

describe('cross-compat fixture', () => {
  it('builds a vault exercising every format feature', async () => {
    const v = await freshVault();
    const manifest = await v.open();
    // small shards → rollover across several data repos
    await manifest.edit([], (r) => ({
      ...r,
      settings: { ...r.settings, shardCapBytes: 4 * 1024 * 1024 },
    }));
    const loc = { owner: 'octo', prefix: 'repovault' };
    const mk = (spaceSaver = false) =>
      new Uploader({
        gh: v.client,
        owner: 'octo',
        unlocked: v.created.unlocked,
        manifest,
        media: {
          sha256: sha256File,
          analyze: async (f) => ({
            thumb: utf8(`thumb ${f.name}`),
            capturedAt: '2023-05-04T03:02:01.000Z',
          }),
          ...(spaceSaver ? { toAvif: async () => utf8('pretend-avif') } : {}),
        },
        encryptor: { encrypt: encryptChunk },
        jobs: new MemoryJobStore(),
        createShard: (n) => createDataShard(v.client, loc, n),
      });
    let seed = 0x9e3779b9;
    const noise = (n: number) =>
      new Uint8Array(n).map(
        () => ((seed ^= seed << 13), (seed ^= seed >>> 17), (seed ^= seed << 5), seed & 255),
      );
    const big = noise(1024 * 1024);
    const files: Record<string, Uint8Array> = {
      'photo.jpg': new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...noise(5000)]),
      'data.csv': utf8(
        'id,name,value\n' +
          Array.from({ length: 20000 }, (_, i) => `${i},row ${i},${i * 7}`).join('\n'),
      ),
      'notes.md': utf8('# Notes\n\n' + 'Lorem ipsum dolor sit amet. '.repeat(500)),
      'ünïcödé ✓ name.txt': utf8('unicode name works'),
      'big.bin': new Uint8Array(9 * 1024 * 1024).map((_, i) => big[i % big.length]! ^ (i >> 20)),
      'empty.txt': new Uint8Array(0),
      'trashed.txt': utf8('in the trash'),
      'purged.txt': utf8('gone forever'),
    };
    const up = mk();
    await up.add(
      Object.entries(files).map(
        ([n, b]) =>
          new File([new Uint8Array(b)], n, { type: n.endsWith('.csv') ? 'text/csv' : '' }),
      ),
    );
    await up.drain();
    // Space Saver entry (lossy transform; Python must not check its sha256)
    await manifest.edit([], (r) => ({ ...r, settings: { ...r.settings, spaceSaver: true } }));
    const ss = mk(true);
    await ss.add([
      new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe1, ...noise(3000)])], 'saver.jpg', {
        type: 'image/jpeg',
      }),
    ]);
    await ss.drain();
    expect([...up.snapshot().items, ...ss.snapshot().items].every((i) => i.status === 'done')).toBe(
      true,
    );

    const ctx = { manifest, gh: v.client, owner: 'octo' };
    const byName = (n: string) => manifest.all().find((e) => e.name === n)!;
    const album = await lib.createAlbum(ctx, 'Holiday');
    await lib.addToAlbum(ctx, [byName('photo.jpg').id], album);
    await lib.setFavorite(ctx, [byName('photo.jpg').id], true);
    await lib.moveToTrash(ctx, [byName('trashed.txt').id]);
    await lib.purge(ctx, [byName('purged.txt').id]);

    const shards = manifest.getRoot().shards;
    expect(shards.length).toBeGreaterThan(1);
    expect(byName('data.csv').transform.compression).toBe('zstd');
    expect(byName('data.csv').chunks[0]!.compressed).toBe(true);
    expect(byName('big.bin').chunks).toHaveLength(2);

    if (!OUT) return;
    const repos = ['repovault-index', ...shards.map((s) => s.repo)];
    for (const repo of repos) {
      for (const path of v.gh.paths(repo)) {
        const target = join(OUT, repo, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, v.gh.file(repo, path)!);
      }
    }
    const expected = await Promise.all(
      Object.entries(files)
        .filter(([n]) => n !== 'purged.txt')
        .map(async ([name, bytes]) => ({
          name,
          sha256: await sha(bytes),
          inTrash: name === 'trashed.txt',
        })),
    );
    expected.push({ name: 'saver.avif', sha256: await sha(utf8('pretend-avif')), inTrash: false });
    await writeFile(
      join(OUT, 'expected.json'),
      JSON.stringify(
        {
          passphrase: PASS,
          recoveryKey: v.created.recoveryKey,
          dataRepos: shards.map((s) => s.repo),
          files: expected,
          favorite: 'photo.jpg',
          album: 'Holiday',
        },
        null,
        2,
      ),
    );
  }, 120_000);
});
