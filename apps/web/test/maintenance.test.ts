import { utf8 } from '@repovault/core';
import { describe, expect, it } from 'vitest';
import { MemoryBlobCache, MemoryJobStore } from '../src/vault/cache';
import * as lib from '../src/vault/library';
import { exportZip, fsck, reclaimSpace, removeOrphans, usage } from '../src/vault/maintenance';
import { encryptChunk, sha256File } from '../src/vault/media';
import { VaultReader } from '../src/vault/reader';
import { Uploader } from '../src/vault/uploader';
import { freshVault } from './helpers';

async function vaultWith(names: string[]) {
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
  await up.add(names.map((n) => new File([utf8(`content of ${n}`)], n, { type: 'text/plain' })));
  await up.drain();
  const ctx = { manifest, gh: v.client, owner: 'octo' };
  return { ...v, manifest, ctx };
}

const contains = (hay: Uint8Array, needle: Uint8Array) => {
  outer: for (let i = 0; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
};

describe('maintenance', () => {
  it('usage reports per-shard bytes and file counts', async () => {
    const { ctx } = await vaultWith(['a.txt', 'b.txt']);
    const [u] = usage(ctx);
    expect(u).toMatchObject({ repo: 'repovault-data-0001', files: 2, sealed: false });
    expect(u!.bytesUsed).toBeGreaterThan(0);
  });

  it('fsck is clean after uploads, then finds orphans and missing objects', async () => {
    const { ctx, gh, manifest } = await vaultWith(['a.txt', 'b.txt']);
    expect(await fsck(ctx)).toMatchObject({ checkedFiles: 2, missing: [], orphans: [] });

    const orphan = `c/ab/ab${'0'.repeat(30)}`;
    gh.pushExternal('repovault-data-0001', orphan, 'junk');
    const victim = manifest.all()[0]!;
    await ctx.gh.commitTree('octo', 'repovault-data-0001', async () => ({
      changes: [{ path: victim.chunks[0]!.path, sha: null }],
      message: 'oops',
    }));
    const r = await fsck(ctx);
    expect(r.orphans).toEqual([{ repo: 'repovault-data-0001', path: orphan }]);
    expect(r.missing.map((m) => m.file.id)).toEqual([victim.id]);
    expect(await removeOrphans(ctx, r.orphans)).toBe(1);
    expect(gh.paths('repovault-data-0001')).not.toContain(orphan);
  });

  it("reclaim removes purged files' packs and squashes every repo to one commit", async () => {
    const { ctx, gh, manifest, open } = await vaultWith(['a.txt']);
    const e = manifest.all()[0]!;
    await lib.purge(ctx, [e.id]); // leaves the thumbnail pack behind
    expect(gh.paths('repovault-data-0001').some((p) => p.startsWith('t/'))).toBe(true);
    const steps: string[] = [];
    const { removed } = await reclaimSpace(ctx, 'repovault', (s) => steps.push(s));
    expect(removed).toBe(1);
    expect(gh.paths('repovault-data-0001')).toEqual(['README.md']);
    expect(gh.commitCount('repovault-data-0001')).toBe(1);
    expect(gh.commitCount('repovault-index')).toBe(1);
    expect(steps.at(-1)).toBe('Compacting repovault-index');
    expect((await open()).all()).toEqual([]); // the squashed index still decrypts
  });

  it('exports a zip with manifest.json, decrypted files and de-duplicated names', async () => {
    const { ctx, client, created, manifest } = await vaultWith(['same.txt', 'other.txt']);
    // a second "same.txt" with different content
    const up = new Uploader({
      gh: client,
      owner: 'octo',
      unlocked: created.unlocked,
      manifest,
      media: { sha256: sha256File, analyze: async () => ({}) },
      encryptor: { encrypt: encryptChunk },
      jobs: new MemoryJobStore(),
    });
    await up.add([new File([utf8('second same')], 'same.txt')]);
    await up.drain();
    await lib.moveToTrash(ctx, [manifest.all().find((x) => x.name === 'other.txt')!.id]);
    const reader = new VaultReader(client, 'octo', created.unlocked, new MemoryBlobCache());
    let last = 0;
    const zip = new Uint8Array(await exportZip(ctx, reader, (d) => (last = d)).arrayBuffer());
    expect(zip[0]).toBe(0x50); // "PK"
    expect(contains(zip, utf8('content of same.txt'))).toBe(true);
    expect(contains(zip, utf8('second same'))).toBe(true);
    expect(contains(zip, utf8('content of other.txt'))).toBe(false); // trashed
    expect(contains(zip, utf8('same (2).txt'))).toBe(true);
    expect(contains(zip, utf8('"manifest.json"')) || contains(zip, utf8('manifest.json'))).toBe(
      true,
    );
    expect(last).toBe(
      manifest
        .all()
        .filter((x) => !x.deletedAt)
        .reduce((n, x) => n + x.size, 0),
    );
  });
});
