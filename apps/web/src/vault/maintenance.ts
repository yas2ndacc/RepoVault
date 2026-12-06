/**
 * Vault maintenance (SPEC §9 fsck, §12 Phase 4): usage per data repo, integrity check, orphan
 * cleanup, "Reclaim space" (history squash) and decrypted export.
 */
import { type FileEntry, ROOT_PATH, isObjectPath } from '@repovault/core';
import { downloadZip } from 'client-zip';
import type { LibraryCtx } from './library';
import type { VaultReader } from './reader';
import { repoNames } from './service';

export type ShardUsage = {
  id: string;
  repo: string;
  bytesUsed: number;
  capBytes: number;
  sealed: boolean;
  files: number;
};

export function usage(ctx: LibraryCtx): ShardUsage[] {
  const root = ctx.manifest.getRoot();
  const files = new Map<string, number>();
  for (const e of ctx.manifest.all()) {
    const shard = e.chunks[0]?.shard;
    if (shard) files.set(shard, (files.get(shard) ?? 0) + 1);
  }
  return root.shards.map((s) => ({
    id: s.id,
    repo: s.repo,
    bytesUsed: s.bytesUsed,
    capBytes: root.settings.shardCapBytes,
    sealed: s.sealed,
    files: files.get(s.repo) ?? 0,
  }));
}

export type FsckReport = {
  checkedFiles: number;
  /** Manifest entries whose chunk or thumbnail object is missing from its shard (or has another SHA). */
  missing: { file: FileEntry; path: string }[];
  /** Objects in a shard tree that nothing in the manifest references. */
  orphans: { repo: string; path: string }[];
};

/** Compare every manifest reference with the shard trees. Read-only. */
export async function fsck(
  ctx: LibraryCtx,
  onProgress?: (done: number, total: number) => void,
): Promise<FsckReport> {
  await ctx.manifest.refresh(); // don't call another device's fresh upload an orphan
  const root = ctx.manifest.getRoot();
  const entries = ctx.manifest.all();
  const wanted = new Map<string, Map<string, string>>(); // repo → path → sha
  const want = (repo: string, path: string, sha: string) => {
    let m = wanted.get(repo);
    if (!m) wanted.set(repo, (m = new Map()));
    m.set(path, sha);
  };
  for (const e of entries) {
    for (const c of e.chunks) want(c.shard, c.path, c.blobSha);
    for (const t of [e.thumb, e.preview]) if (t) want(t.shard, t.pack, t.packSha);
  }
  const report: FsckReport = { checkedFiles: entries.length, missing: [], orphans: [] };
  const trees = new Map<string, Map<string, string>>();
  let done = 0;
  for (const s of root.shards) {
    const tree = new Map((await ctx.gh.listTree(ctx.owner, s.repo)).map((x) => [x.path, x.sha]));
    trees.set(s.repo, tree);
    const refs = wanted.get(s.repo) ?? new Map<string, string>();
    for (const [path] of tree)
      if (isObjectPath(path) && !refs.has(path)) report.orphans.push({ repo: s.repo, path });
    onProgress?.(++done, root.shards.length);
  }
  for (const e of entries) {
    const refs: [string, string, string][] = [
      ...e.chunks.map((c): [string, string, string] => [c.shard, c.path, c.blobSha]),
      ...[e.thumb, e.preview].flatMap((t): [string, string, string][] =>
        t ? [[t.shard, t.pack, t.packSha]] : [],
      ),
    ];
    for (const [repo, path, sha] of refs) {
      if (trees.get(repo)?.get(path) !== sha) {
        report.missing.push({ file: e, path });
        break;
      }
    }
  }
  return report;
}

/** Delete orphaned objects (one commit per shard). */
export async function removeOrphans(
  ctx: LibraryCtx,
  orphans: FsckReport['orphans'],
): Promise<number> {
  const byRepo = new Map<string, string[]>();
  for (const o of orphans) byRepo.set(o.repo, [...(byRepo.get(o.repo) ?? []), o.path]);
  for (const [repo, paths] of byRepo) {
    await ctx.gh.commitTree(ctx.owner, repo, async () => ({
      changes: paths.map((path) => ({ path, sha: null })),
      message: `rv: remove ${paths.length} unreferenced objects`,
    }));
  }
  return orphans.length;
}

/**
 * Reclaim space (SPEC §8): deleted files stay in git history until it's rewritten. Remove orphans
 * (purged files' thumbnail packs, interrupted uploads), then squash every repo's history to one
 * commit. GitHub frees the space on its own schedule (repo size can take hours to update).
 */
export async function reclaimSpace(
  ctx: LibraryCtx,
  prefix: string,
  onStep?: (label: string) => void,
): Promise<{ removed: number }> {
  onStep?.('Checking for unreferenced objects');
  const report = await fsck(ctx);
  const removed = report.orphans.length ? await removeOrphans(ctx, report.orphans) : 0;
  const repos = [...ctx.manifest.getRoot().shards.map((s) => s.repo), repoNames(prefix).index];
  for (const repo of repos) {
    onStep?.(`Compacting ${repo}`);
    await ctx.gh.squashHistory(ctx.owner, repo, 'rv: compact history (reclaim space)');
  }
  // The squashed index must still decrypt: re-read it.
  if (!(await ctx.gh.readFile(ctx.owner, repoNames(prefix).index, ROOT_PATH)))
    throw new Error('index lost after compaction');
  return { removed };
}

// ---------------------------------------------------------------------------------------------
// Export (decrypted zip, streamed)
// ---------------------------------------------------------------------------------------------

function zipPath(e: FileEntry, used: Set<string>): string {
  const d = (e.capturedAt ?? e.uploadedAt).slice(0, 7).replace('-', '/');
  const safe =
    [...e.name]
      .map((ch) => (ch.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(ch) ? '_' : ch))
      .join('') || 'file';
  let p = `files/${d}/${safe}`;
  for (let n = 2; used.has(p.toLowerCase()); n++) {
    const dot = safe.lastIndexOf('.');
    p = `files/${d}/${dot > 0 ? `${safe.slice(0, dot)} (${n})${safe.slice(dot)}` : `${safe} (${n})`}`;
  }
  used.add(p.toLowerCase());
  return p;
}

function fileStream(
  reader: VaultReader,
  e: FileEntry,
  onBytes: (n: number) => void,
): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    async pull(ctrl) {
      if (i >= e.chunks.length) return ctrl.close();
      const bytes = await reader.chunk(e, i++);
      onBytes(bytes.length);
      ctrl.enqueue(bytes);
    },
  });
}

/** A streaming zip Response of every non-deleted file plus a manifest.json (names, dates, albums). */
export function exportZip(
  ctx: LibraryCtx,
  reader: VaultReader,
  onProgress?: (done: number, total: number) => void,
): Response {
  const entries = ctx.manifest.all().filter((e) => !e.deletedAt);
  const total = entries.reduce((n, e) => n + e.size, 0);
  let done = 0;
  const used = new Set<string>();
  const albums = ctx.manifest.getRoot().albums.filter((a) => !a.deletedAt);
  const index = entries.map((e) => ({
    path: zipPath(e, used),
    name: e.name,
    size: e.size,
    mime: e.mime,
    sha256: e.sha256,
    capturedAt: e.capturedAt ?? null,
    uploadedAt: e.uploadedAt,
    favorite: e.favorite,
    albums: e.albumIds.map((id) => albums.find((a) => a.id === id)?.name).filter(Boolean),
  }));
  async function* files() {
    yield {
      name: 'manifest.json',
      lastModified: new Date(),
      input: JSON.stringify(
        { exportedAt: new Date().toISOString(), albums: albums.map((a) => a.name), files: index },
        null,
        2,
      ),
    };
    for (const [k, e] of entries.entries()) {
      yield {
        name: index[k]?.path ?? e.name,
        lastModified: new Date(e.capturedAt ?? e.uploadedAt),
        size: e.size,
        input: fileStream(reader, e, (n) => onProgress?.((done += n), total)),
      };
    }
  }
  return downloadZip(files());
}

/** Save a streamed Response to disk: File System Access API (flat memory) or a blob fallback. */
export async function saveResponse(res: Response, name: string): Promise<void> {
  const picker = (
    window as unknown as { showSaveFilePicker?: (o: object) => Promise<FileSystemFileHandle> }
  ).showSaveFilePicker;
  if (picker && res.body) {
    const handle = await picker({ suggestedName: name });
    await res.body.pipeTo(await handle.createWritable());
    return;
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
