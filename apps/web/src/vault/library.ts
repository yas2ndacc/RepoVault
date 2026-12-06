/**
 * Library actions on the manifest (SPEC §8 deletes, §9): favorites, trash/restore, permanent
 * delete (purge), albums. Every edit bumps `updatedAt` so the core LWW merge keeps it.
 */
import type { Album, FileEntry } from '@repovault/core';
import { newFileId } from '@repovault/core';
import type { GitHubClient } from '@repovault/github';
import type { ManifestStore } from './manifest-store';

export const TRASH_DAYS = 30;

export type LibraryCtx = {
  manifest: ManifestStore;
  gh: GitHubClient;
  owner: string;
  now?: () => Date;
};
type Ctx = LibraryCtx;

const stamp = (c: Ctx) => (c.now?.() ?? new Date()).toISOString();

/**
 * An edit must sort after the version it edits, even if this device's clock is behind the one
 * that wrote it (LWW merge on `updatedAt`). So: max(now, previous + 1 ms).
 */
export function after(previous: string, now: string): string {
  const prev = Date.parse(previous);
  return Number.isFinite(prev) && prev >= Date.parse(now) ? new Date(prev + 1).toISOString() : now;
}

/** `fn` gets the skew-safe `updatedAt` and the wall-clock time (for deletedAt etc.). */
function update(
  c: Ctx,
  ids: readonly string[],
  fn: (e: FileEntry, updatedAt: string, now: string) => FileEntry,
): Promise<void> {
  const ts = stamp(c);
  const changed = ids
    .map((id) => c.manifest.get(id))
    .filter((e): e is FileEntry => !!e && !e.purgedAt)
    .map((e) => fn(e, after(e.updatedAt, ts), ts));
  return changed.length ? c.manifest.edit(changed) : Promise.resolve();
}

export function setFavorite(c: Ctx, ids: readonly string[], favorite: boolean): Promise<void> {
  return update(c, ids, (e, ts) => ({ ...e, favorite, updatedAt: ts }));
}

export function moveToTrash(c: Ctx, ids: readonly string[]): Promise<void> {
  return update(c, ids, (e, updatedAt, now) => ({ ...e, deletedAt: now, updatedAt }));
}

export function restore(c: Ctx, ids: readonly string[]): Promise<void> {
  return update(c, ids, (e, ts) => {
    const { deletedAt: _gone, ...rest } = e;
    return { ...rest, updatedAt: ts };
  });
}

/**
 * Permanently delete: remove the chunk objects from each shard's tree, then tombstone the entries
 * (data first, like uploads). Space isn't reclaimed until "Reclaim space" (Phase 4) because of git
 * history. Thumbnail packs are shared per batch and stay until a reclaim.
 */
export async function purge(c: Ctx, ids: readonly string[]): Promise<void> {
  const entries = ids
    .map((id) => c.manifest.get(id))
    .filter((e): e is FileEntry => !!e && !e.purgedAt);
  if (!entries.length) return;
  const byShard = new Map<string, string[]>();
  for (const e of entries)
    for (const ch of e.chunks) byShard.set(ch.shard, [...(byShard.get(ch.shard) ?? []), ch.path]);
  for (const [shard, paths] of byShard) {
    await c.gh.commitTree(c.owner, shard, async () => ({
      changes: paths.map((path) => ({ path, sha: null })),
      message: `rv: remove ${paths.length} objects`,
    }));
  }
  const ts = stamp(c);
  // Tombstones keep only what the merge needs; the name and layout are dropped.
  await c.manifest.edit(
    entries.map((e) => ({
      id: e.id,
      name: '',
      mime: 'application/octet-stream',
      kind: 'other',
      size: 0,
      sha256: '',
      uploadedAt: e.uploadedAt,
      updatedAt: after(e.updatedAt, ts),
      albumIds: [],
      favorite: false,
      deletedAt: e.deletedAt ?? ts,
      purgedAt: ts,
      transform: { compression: 'none' },
      chunkSize: e.chunkSize,
      chunks: [],
    })),
  );
}

export function trashed(manifest: ManifestStore): FileEntry[] {
  return manifest.all().filter((e) => e.deletedAt);
}

export function emptyTrash(c: Ctx): Promise<void> {
  return purge(
    c,
    trashed(c.manifest).map((e) => e.id),
  );
}

/** SPEC §8: items in the trash longer than 30 days are purged. */
export function purgeExpired(c: Ctx): Promise<void> {
  const cutoff = (c.now?.() ?? new Date()).getTime() - TRASH_DAYS * 86_400_000;
  const expired = trashed(c.manifest).filter((e) => Date.parse(e.deletedAt ?? '') < cutoff);
  return purge(
    c,
    expired.map((e) => e.id),
  );
}

// ---------------------------------------------------------------------------------------------
// Albums (names are encrypted with the root, like everything in the manifest)
// ---------------------------------------------------------------------------------------------

export function liveAlbums(manifest: ManifestStore): Album[] {
  return manifest
    .getRoot()
    .albums.filter((a) => !a.deletedAt)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function createAlbum(c: Ctx, name: string): Promise<string> {
  const id = newFileId().slice(0, 16);
  const ts = stamp(c);
  await c.manifest.edit([], (root) => ({
    ...root,
    albums: [...root.albums, { id, name: name.trim(), createdAt: ts, updatedAt: ts }],
  }));
  return id;
}

export function renameAlbum(c: Ctx, id: string, name: string): Promise<void> {
  const ts = stamp(c);
  return c.manifest.edit([], (root) => ({
    ...root,
    albums: root.albums.map((a) =>
      a.id === id ? { ...a, name: name.trim(), updatedAt: after(a.updatedAt, ts) } : a,
    ),
  }));
}

export function deleteAlbum(c: Ctx, id: string): Promise<void> {
  const ts = stamp(c);
  return c.manifest.edit([], (root) => ({
    ...root,
    albums: root.albums.map((a) =>
      a.id === id ? { ...a, deletedAt: ts, updatedAt: after(a.updatedAt, ts) } : a,
    ),
  }));
}

export function addToAlbum(c: Ctx, ids: readonly string[], albumId: string): Promise<void> {
  return update(c, ids, (e, ts) =>
    e.albumIds.includes(albumId) ? e : { ...e, albumIds: [...e.albumIds, albumId], updatedAt: ts },
  );
}

export function removeFromAlbum(c: Ctx, ids: readonly string[], albumId: string): Promise<void> {
  return update(c, ids, (e, ts) => ({
    ...e,
    albumIds: e.albumIds.filter((a) => a !== albumId),
    updatedAt: ts,
  }));
}

// ---------------------------------------------------------------------------------------------
// Stats ("how much am I storing, how much did compression save")
// ---------------------------------------------------------------------------------------------

export type VaultStats = {
  files: number;
  photos: number;
  videos: number;
  originalBytes: number;
  storedBytes: number;
  trashCount: number;
};

export function stats(manifest: ManifestStore): VaultStats {
  const s: VaultStats = {
    files: 0,
    photos: 0,
    videos: 0,
    originalBytes: 0,
    storedBytes: 0,
    trashCount: 0,
  };
  for (const e of manifest.all()) {
    if (e.deletedAt) {
      s.trashCount++;
      continue;
    }
    s.files++;
    if (e.kind === 'image') s.photos++;
    if (e.kind === 'video') s.videos++;
    s.originalBytes += e.size;
    s.storedBytes += e.chunks.reduce((n, c) => n + c.encSize, 0);
  }
  return s;
}
