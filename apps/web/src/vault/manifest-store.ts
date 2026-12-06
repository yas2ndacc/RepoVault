/**
 * The decrypted manifest, kept in memory while unlocked (SPEC §7).
 *
 * - Load: root.enc from the index repo head, then each partition by blob SHA, cache-first.
 * - Edit: changes apply locally at once (optimistic UI) and are committed in batches.
 * - Commit: built on the current head. If another tab or device committed first, the remote root
 *   and partitions are merged (core merge = a join, so no edit is lost), then written again.
 */
import {
  type FileEntry,
  type Partition,
  type PartitionRef,
  ROOT_PATH,
  type Root,
  type UnlockedVault,
  canonicalJson,
  emptyPartition,
  manifestKey,
  mergeFiles,
  mergeRoot,
  openManifestObject,
  parsePartition,
  parseRoot,
  partitionKey,
  partitionPath,
  sealManifestObject,
} from '@repovault/core';
import type { CommitContext, GitHubClient } from '@repovault/github';
import type { BlobCache } from './cache';
import { type VaultLocation, repoNames } from './service';

export type RootEdit = (root: Root) => Root;

type Listener = () => void;

export class ManifestStore {
  /** Last committed (or remote-merged) root. The view adds pending edits on top. */
  private base: Root;
  private partitions = new Map<string, Partition>();
  private files = new Map<string, FileEntry>();
  private pendingFiles = new Map<string, FileEntry>();
  private pendingRoot: RootEdit[] = [];
  private flushing: Promise<void> | null = null;
  private waiters: { resolve: () => void; reject: (e: unknown) => void }[] = [];
  private listeners = new Set<Listener>();
  /** Bumps on every change; React subscribes to it. */
  version = 0;

  private constructor(
    private readonly gh: GitHubClient,
    private readonly loc: VaultLocation,
    private readonly key: CryptoKey,
    private readonly cache: BlobCache,
    root: Root,
  ) {
    this.base = root;
  }

  static async load(
    gh: GitHubClient,
    loc: VaultLocation,
    unlocked: UnlockedVault,
    cache: BlobCache,
  ): Promise<ManifestStore> {
    const key = await manifestKey(unlocked.dek);
    const index = repoNames(loc.prefix).index;
    const bytes = await gh.readFile(loc.owner, index, ROOT_PATH);
    if (!bytes) throw new Error('manifest/root.enc is missing from the index repo');
    const root = parseRoot(await openManifestObject(key, ROOT_PATH, bytes));
    const store = new ManifestStore(gh, loc, key, cache, root);
    await Promise.all(
      root.partitions.map(async (ref) =>
        store.adoptPartition(ref.key, await store.fetchPartition(ref)),
      ),
    );
    return store;
  }

  private get indexRepo(): string {
    return repoNames(this.loc.prefix).index;
  }

  /** Encrypted partition bytes by blob SHA: IndexedDB first, then GitHub. */
  private async fetchPartition(ref: PartitionRef): Promise<Partition> {
    let bytes = await this.cache.get(ref.blobSha);
    if (!bytes) {
      bytes = await this.gh.getBlob(this.loc.owner, this.indexRepo, ref.blobSha);
      await this.cache.put(ref.blobSha, bytes);
    }
    return parsePartition(await openManifestObject(this.key, ref.path, bytes));
  }

  private adoptPartition(key: string, p: Partition): void {
    this.partitions.set(key, p);
    for (const [id, e] of Object.entries(p.files))
      this.files.set(id, this.pendingFiles.get(id) ?? e);
  }

  // ---------------------------------------------------------------------------------------------
  // Read API
  // ---------------------------------------------------------------------------------------------

  getRoot(): Root {
    return this.pendingRoot.reduce((r, edit) => edit(r), this.base);
  }

  get(id: string): FileEntry | undefined {
    return this.files.get(id);
  }

  /** All entries that still exist (not purged), including the trash. */
  all(): FileEntry[] {
    return [...this.files.values()].filter((e) => !e.purgedAt);
  }

  /** Dedupe (SPEC §6.1): an undeleted entry with the same content hash. */
  findBySha256(sha256: string): FileEntry | undefined {
    for (const e of this.files.values())
      if (e.sha256 === sha256 && !e.deletedAt && !e.purgedAt) return e;
    return undefined;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    this.version++;
    this.listeners.forEach((l) => l());
  }

  // ---------------------------------------------------------------------------------------------
  // Write API
  // ---------------------------------------------------------------------------------------------

  /**
   * Apply edits locally now and commit them (batched with any other pending edits). Resolves when
   * they are durably in the index repo. `updatedAt` must already be set by the caller.
   */
  edit(entries: FileEntry[], rootEdit?: RootEdit): Promise<void> {
    for (const e of entries) {
      this.pendingFiles.set(e.id, e);
      this.files.set(e.id, e);
    }
    if (rootEdit) this.pendingRoot.push(rootEdit);
    this.changed();
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.kick();
    });
  }

  private kick(): void {
    if (this.flushing) return;
    this.flushing = (async () => {
      // Let edits made in the same tick (or while the previous flush ran) join this commit.
      await new Promise((r) => setTimeout(r, 0));
      while (this.pendingFiles.size || this.pendingRoot.length || this.waiters.length) {
        const files = [...this.pendingFiles.values()];
        const rootEdits = this.pendingRoot;
        const waiters = this.waiters;
        this.pendingFiles = new Map();
        this.pendingRoot = [];
        this.waiters = [];
        if (!files.length && !rootEdits.length) {
          waiters.forEach((w) => w.resolve()); // nothing to write (e.g. a flush barrier)
          continue;
        }
        try {
          await this.commit(files, rootEdits);
          waiters.forEach((w) => w.resolve());
        } catch (e) {
          // Keep the edits queued (local state still shows them) so a later edit retries them.
          for (const f of files) if (!this.pendingFiles.has(f.id)) this.pendingFiles.set(f.id, f);
          this.pendingRoot = [...rootEdits, ...this.pendingRoot];
          waiters.forEach((w) => w.reject(e));
          break;
        }
      }
    })().finally(() => {
      this.flushing = null;
      // Only callers waiting re-trigger a flush; a failed batch waits for the next edit (no retry storm).
      if (this.waiters.length) this.kick();
    });
  }

  /** Re-read the remote manifest and merge it in (other devices' changes). */
  async refresh(): Promise<void> {
    const bytes = await this.gh.readFile(this.loc.owner, this.indexRepo, ROOT_PATH);
    if (!bytes) return;
    await this.mergeRemote(parseRoot(await openManifestObject(this.key, ROOT_PATH, bytes)));
    this.changed();
  }

  private async mergeRemote(remote: Root): Promise<Map<string, Partition>> {
    const remoteParts = new Map<string, Partition>();
    for (const ref of remote.partitions) {
      const mine = this.base.partitions.find((p) => p.key === ref.key);
      if (mine?.blobSha === ref.blobSha) continue;
      const theirs = await this.fetchPartition(ref);
      remoteParts.set(ref.key, theirs);
      const merged = {
        version: 1 as const,
        files: mergeFiles(this.partitions.get(ref.key)?.files ?? {}, theirs.files),
      };
      this.adoptPartition(ref.key, merged);
    }
    this.base = mergeRoot(this.base, remote);
    return remoteParts;
  }

  private async commit(files: FileEntry[], rootEdits: RootEdit[]): Promise<void> {
    const owner = this.loc.owner;
    const index = this.indexRepo;
    let next: { root: Root; parts: Map<string, Partition> } | null = null;

    await this.gh.commitTree(owner, index, async (ctx: CommitContext) => {
      // 1. Merge whatever is at the head we're building on.
      const remoteBytes = await ctx.read(ROOT_PATH);
      const remoteRoot = remoteBytes
        ? parseRoot(await openManifestObject(this.key, ROOT_PATH, remoteBytes))
        : null;
      const remoteParts = remoteRoot
        ? await this.mergeRemote(remoteRoot)
        : new Map<string, Partition>();

      // 2. Apply our file edits to their partitions (LWW by updatedAt via the core merge).
      const touched = new Set<string>();
      const parts = new Map(this.partitions);
      for (const f of files) {
        const key = partitionKey(f.uploadedAt);
        const p = parts.get(key) ?? emptyPartition();
        parts.set(key, { version: 1, files: mergeFiles(p.files, { [f.id]: f }) });
        touched.add(key);
      }
      // Partitions where we hold entries the remote lacks (e.g. an earlier failed commit).
      for (const [key, p] of parts) {
        const theirs = remoteParts.get(key);
        if (theirs && canonicalJson(theirs) !== canonicalJson(p)) touched.add(key);
        if (!remoteRoot?.partitions.some((r) => r.key === key)) touched.add(key);
      }

      // 3. Seal and upload touched partitions, then the root that points at them.
      const changes: { path: string; sha: string }[] = [];
      let root = this.base;
      for (const key of [...touched].sort()) {
        const p = parts.get(key) ?? emptyPartition();
        const path = partitionPath(key);
        const sealed = await sealManifestObject(this.key, path, p);
        const sha = await this.gh.createBlob(owner, index, sealed);
        await this.cache.put(sha, sealed);
        const live = Object.values(p.files).filter((e) => !e.purgedAt);
        const ref: PartitionRef = {
          key,
          path,
          blobSha: sha,
          count: live.length,
          bytes: live.reduce((n, e) => n + e.size, 0),
        };
        root = {
          ...root,
          partitions: [...root.partitions.filter((r) => r.key !== key), ref].sort((a, b) =>
            a.key < b.key ? -1 : 1,
          ),
        };
        changes.push({ path, sha });
      }
      for (const edit of rootEdits) root = edit(root);
      root = {
        ...root,
        rev: Math.max(root.rev, remoteRoot?.rev ?? 0) + 1,
        updatedAt: new Date().toISOString(),
      };
      const rootSha = await this.gh.createBlob(
        owner,
        index,
        await sealManifestObject(this.key, ROOT_PATH, root),
      );
      changes.push({ path: ROOT_PATH, sha: rootSha });
      next = { root, parts };
      return { changes, message: 'rv: update index' };
    });

    const done = next as { root: Root; parts: Map<string, Partition> } | null;
    if (done) {
      this.base = done.root;
      for (const [key, p] of done.parts) this.adoptPartition(key, p);
      // Pending edits made meanwhile stay applied on top (adoptPartition prefers them).
      this.changed();
    }
  }
}
