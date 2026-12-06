import { describe, expect, it } from 'vitest';
import { MemoryBlobCache } from '../src/vault/cache';
import { entry, freshVault } from './helpers';

describe('ManifestStore', () => {
  it('commits edits into monthly partitions and reloads them on another device', async () => {
    const { gh, open } = await freshVault();
    const a = await open();
    const e1 = entry({ uploadedAt: '2026-11-30T23:00:00.000Z' });
    const e2 = entry({ uploadedAt: '2026-12-01T01:00:00.000Z' });
    await a.edit([e1, e2]);
    expect(gh.paths('repovault-index')).toEqual([
      'README.md',
      'manifest/files/2026-11.enc',
      'manifest/files/2026-12.enc',
      'manifest/root.enc',
      'vault.json',
    ]);
    expect(a.getRoot().partitions.map((p) => [p.key, p.count])).toEqual([
      ['2026-11', 1],
      ['2026-12', 1],
    ]);
    const b = await open();
    expect(b.get(e1.id)).toEqual(e1);
    expect(b.findBySha256(e2.sha256)?.id).toBe(e2.id);
    expect(b.getRoot().rev).toBe(1);
  });

  it('batches edits made together into one commit', async () => {
    const { gh, open } = await freshVault();
    const s = await open();
    const before = gh.commitCount('repovault-index');
    await Promise.all([s.edit([entry()]), s.edit([entry()]), s.edit([entry()])]);
    expect(gh.commitCount('repovault-index')).toBe(before + 1);
    expect(s.all()).toHaveLength(3);
  });

  it('two tabs editing concurrently both end up in the manifest (merge on conflict)', async () => {
    const { gh, open } = await freshVault();
    const tab1 = await open();
    const tab2 = await open();
    const fromTab1 = Array.from({ length: 5 }, () => entry());
    const fromTab2 = Array.from({ length: 5 }, () => entry());
    // tab2 commits in the middle of tab1's commit
    let raced = false;
    gh.beforeRefUpdate = () => {
      if (raced) return;
      raced = true;
      gh.beforeRefUpdate = null;
      void tab2.edit(fromTab2);
    };
    await tab1.edit(fromTab1);
    await new Promise((r) => setTimeout(r, 50));
    await tab2.edit([]); // wait for tab2's pending flush
    const fresh = await open();
    expect(
      fresh
        .all()
        .map((e) => e.id)
        .sort(),
    ).toEqual([...fromTab1, ...fromTab2].map((e) => e.id).sort());
    expect(fresh.getRoot().partitions[0]!.count).toBe(10);
  });

  it('applies root edits exactly once, on top of the remote state', async () => {
    const { open } = await freshVault();
    const a = await open();
    const b = await open();
    const add = (n: number) => (r: ReturnType<typeof a.getRoot>) => ({
      ...r,
      shards: r.shards.map((s) => ({ ...s, bytesUsed: s.bytesUsed + n })),
    });
    await a.edit([], add(100));
    expect(a.getRoot().shards[0]!.bytesUsed).toBe(100);
    await b.edit([], add(5)); // b's base is stale (0); merges remote 100 first
    expect(b.getRoot().shards[0]!.bytesUsed).toBe(105);
    await a.refresh();
    expect(a.getRoot().shards[0]!.bytesUsed).toBe(105);
  });

  it('later edits of the same file win and refresh merges remote edits', async () => {
    const { open } = await freshVault();
    const a = await open();
    const b = await open();
    const e = entry();
    await a.edit([e]);
    await b.refresh();
    await b.edit([{ ...e, favorite: true, updatedAt: '2026-12-07T00:00:00.000Z' }]);
    let notified = 0;
    a.subscribe(() => notified++);
    await a.refresh();
    expect(a.get(e.id)?.favorite).toBe(true);
    expect(notified).toBeGreaterThan(0);
  });

  it('serves partitions from the cache on the next unlock (no GitHub blob reads)', async () => {
    const { gh, open } = await freshVault();
    const cache = new MemoryBlobCache();
    const a = await open(cache);
    await a.edit([entry(), entry({ uploadedAt: '2026-01-05T00:00:00.000Z' })]);
    gh.log.length = 0;
    const again = await open(cache);
    expect(again.all()).toHaveLength(2);
    expect(gh.log.filter((r) => r.path.includes('/git/blobs/'))).toEqual([]);
  });

  it('a failed commit rejects but keeps the edit queued for the next one', async () => {
    const { gh, open } = await freshVault();
    const s = await open();
    gh.intercept = (method) =>
      method === 'PATCH' ? new Response('{"message":"boom"}', { status: 500 }) : null;
    const e = entry();
    await expect(s.edit([e])).rejects.toThrow();
    expect(s.get(e.id)).toEqual(e); // still visible locally
    expect((await open()).get(e.id)).toBeUndefined();
    gh.intercept = null;
    await s.edit([]); // retries the queued edit
    expect((await open()).get(e.id)).toEqual(e);
  });
});
