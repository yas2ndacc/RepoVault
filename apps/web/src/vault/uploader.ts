/**
 * Upload pipeline (SPEC §6): classify → hash → dedupe → thumbnails/metadata → chunk → encrypt →
 * upload blobs → batch-commit data (chunks + one thumbnail pack) → batch-commit the manifest.
 *
 * Durability order (§6.3.6): the data commit happens BEFORE the manifest edit, so a crash leaves
 * orphaned objects (found by fsck later), never a manifest entry pointing at missing data.
 *
 * Resume: interrupted files are remembered by fingerprint only. Re-selecting them skips the ones
 * already committed (content-hash dedupe) and uploads the rest.
 */
import {
  CHUNK_SIZE,
  type ChunkRef,
  type Classified,
  type CompressionAlg,
  type EncryptedChunk,
  type FileEntry,
  type PackInput,
  SNIFF_BYTES,
  type UnlockedVault,
  buildPack,
  chunkCount,
  classify,
  compressionPolicy,
  fileKey,
  newFileId,
  newObjectPath,
  thumbKey,
  toHex,
  utf8,
  worthCompressing,
} from '@repovault/core';
import type { GitHubClient } from '@repovault/github';
import type { JobStore } from './cache';
import type { ManifestStore } from './manifest-store';

export type MediaInfo = {
  width?: number;
  height?: number;
  capturedAt?: string;
  durationSec?: number;
  /** WebP/JPEG bytes, ≤ 400 px. */
  thumb?: Uint8Array;
  /** ≤ 1600 px, only for large images. */
  preview?: Uint8Array;
};

export interface MediaProcessor {
  sha256(file: Blob): Promise<string>;
  analyze(file: File, c: Classified): Promise<MediaInfo>;
  /** Space Saver (optional): AVIF re-encode, or null when not possible. */
  toAvif?(file: File, c: Classified): Promise<Uint8Array | null>;
}

/** Types Space Saver converts (SPEC §6.2). Already-AVIF/WebP/GIF stay as they are. */
const SPACE_SAVER_TYPES = new Set(['image/jpeg', 'image/png', 'image/heic', 'image/heif']);
export const SPACE_SAVER_QUALITY = 65;

export interface ChunkEncryptor {
  encrypt(
    file: Blob,
    index: number,
    o: { key: CryptoKey; fileId: string; chunkSize: number; compression: CompressionAlg },
  ): Promise<EncryptedChunk>;
}

export type ItemStatus =
  | 'queued'
  | 'preparing'
  | 'uploading'
  | 'committing'
  | 'done'
  | 'duplicate'
  | 'cancelled'
  | 'error';

export type UploadItem = {
  key: number;
  name: string;
  size: number;
  status: ItemStatus;
  /** Plaintext bytes uploaded so far. */
  uploaded: number;
  /** Encrypted bytes stored (for savings stats). */
  stored: number;
  compressed: boolean;
  error?: string;
  fileId?: string;
};

export type UploaderOptions = {
  gh: GitHubClient;
  owner: string;
  unlocked: UnlockedVault;
  manifest: ManifestStore;
  media: MediaProcessor;
  encryptor: ChunkEncryptor;
  jobs: JobStore;
  /** SPEC §6.3 batching. */
  batch?: { files: number; bytes: number; ms: number };
  concurrency?: { files: number; chunksPerFile: number };
  maxFileSize?: number;
  now?: () => Date;
  /**
   * Shard rollover (SPEC §8): create data repo number `n` (idempotent) and return its name.
   * Without it, uploads keep using the last open shard.
   */
  createShard?: (n: number) => Promise<string>;
};

type Task = {
  item: UploadItem;
  file: File;
  fingerprint: string;
  cancelled: boolean;
  /** Bytes reserved in a shard while the file is in flight. */
  res?: { shard: string; bytes: number };
};

type Ready = {
  task: Task;
  entry: FileEntry;
  chunkPaths: { path: string; sha: string }[];
  thumbs: PackInput[];
  shard: string;
  stored: number;
};

class Cancelled extends Error {}

const DEFAULT_BATCH = { files: 20, bytes: 64 * 1024 * 1024, ms: 30_000 };
const DEFAULT_MAX = 4 * 1024 * 1024 * 1024; // SPEC §6.4

/** SPEC §6.2: zstd for compressible types (the manifest records the alg per file). */
export function effectiveCompression(mime: string, name: string): CompressionAlg {
  return compressionPolicy(mime, name);
}

async function fingerprintOf(f: File): Promise<string> {
  const d = await crypto.subtle.digest(
    'SHA-256',
    utf8(`${f.name}\u0000${f.size}\u0000${f.lastModified}`),
  );
  return toHex(new Uint8Array(d));
}

export class Uploader {
  private items: UploadItem[] = [];
  private queue: Task[] = [];
  private tasks = new Map<number, Task>();
  private active = 0;
  private ready: Ready[] = [];
  private readyBytes = 0;
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private paused = false;
  private resumeWaiters: (() => void)[] = [];
  private listeners = new Set<() => void>();
  private nextKey = 1;
  private readonly batch: { files: number; bytes: number; ms: number };
  private readonly conc: { files: number; chunksPerFile: number };
  private readonly now: () => Date;
  /** Shas of files in flight, so two copies in one selection are deduped too. */
  private inFlightSha = new Set<string>();
  version = 0;

  constructor(private readonly o: UploaderOptions) {
    this.batch = o.batch ?? DEFAULT_BATCH;
    this.conc = o.concurrency ?? { files: 4, chunksPerFile: 3 };
    this.now = o.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------------------------

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  snapshot(): { items: UploadItem[]; paused: boolean; busy: boolean } {
    return { items: this.items.map((i) => ({ ...i })), paused: this.paused, busy: this.isBusy() };
  }

  isBusy(): boolean {
    return this.active > 0 || this.queue.length > 0 || this.ready.length > 0;
  }

  async add(files: readonly File[]): Promise<void> {
    const max = this.o.maxFileSize ?? DEFAULT_MAX;
    const fresh: Task[] = [];
    for (const file of files) {
      const item: UploadItem = {
        key: this.nextKey++,
        name: file.name,
        size: file.size,
        status: 'queued',
        uploaded: 0,
        stored: 0,
        compressed: false,
      };
      this.items.push(item);
      if (file.size > max) {
        item.status = 'error';
        item.error = `Larger than the ${Math.round(max / 1024 ** 3)} GiB limit`;
        continue;
      }
      const task: Task = { item, file, fingerprint: await fingerprintOf(file), cancelled: false };
      this.tasks.set(item.key, task);
      fresh.push(task);
    }
    await this.o.jobs.add(fresh.map((t) => t.fingerprint));
    this.queue.push(...fresh);
    this.emit();
    this.pump();
  }

  /** How many files from an earlier session never got committed (shown as "re-select to resume"). */
  async interrupted(): Promise<number> {
    const pending = new Set(await this.o.jobs.pending());
    for (const t of this.tasks.values()) pending.delete(t.fingerprint);
    return pending.size;
  }

  async forgetInterrupted(): Promise<void> {
    await this.o.jobs.remove(await this.o.jobs.pending());
  }

  pause(): void {
    this.paused = true;
    this.emit();
  }

  resume(): void {
    this.paused = false;
    this.resumeWaiters.splice(0).forEach((r) => r());
    this.emit();
    this.pump();
  }

  cancel(key: number): void {
    const t = this.tasks.get(key);
    if (!t || ['done', 'duplicate', 'committing', 'error', 'cancelled'].includes(t.item.status))
      return;
    t.cancelled = true;
    this.queue = this.queue.filter((q) => q !== t);
    this.ready = this.ready.filter((r) => r.task !== t);
    t.item.status = 'cancelled';
    void this.o.jobs.remove([t.fingerprint]);
    this.emit();
  }

  cancelAll(): void {
    for (const t of this.tasks.values()) this.cancel(t.item.key);
  }

  clearFinished(): void {
    this.items = this.items.filter(
      (i) => !['done', 'duplicate', 'cancelled', 'error'].includes(i.status),
    );
    this.emit();
  }

  /** Resolves when everything queued so far has been committed or has failed. */
  async drain(): Promise<void> {
    while (this.isBusy()) {
      await new Promise<void>((resolve) => {
        const off = this.subscribe(() => {
          if (!this.isBusy()) {
            off();
            resolve();
          }
        });
      });
    }
    await this.flushing;
  }

  // ---------------------------------------------------------------------------------------------
  // Pipeline
  // ---------------------------------------------------------------------------------------------

  private emit(): void {
    this.version++;
    this.listeners.forEach((l) => l());
  }

  private async gate(task: Task): Promise<void> {
    while (this.paused) await new Promise<void>((r) => this.resumeWaiters.push(r));
    if (task.cancelled) throw new Cancelled();
  }

  private pump(): void {
    while (!this.paused && this.active < this.conc.files) {
      const task = this.queue.shift();
      if (!task) break;
      this.active++;
      void this.process(task)
        .catch((e: unknown) => {
          this.release(task);
          if (e instanceof Cancelled || task.cancelled) {
            task.item.status = 'cancelled';
          } else {
            task.item.status = 'error';
            task.item.error = e instanceof Error ? e.message : 'Upload failed';
          }
        })
        .finally(() => {
          this.active--;
          this.emit();
          this.pump();
          if (this.active === 0 && this.queue.length === 0) void this.flush();
        });
    }
  }

  private reserved = new Map<string, number>();
  private shardLock: Promise<unknown> = Promise.resolve();

  private release(task: Task): void {
    if (!task.res) return;
    const left = (this.reserved.get(task.res.shard) ?? 0) - task.res.bytes;
    if (left > 0) this.reserved.set(task.res.shard, left);
    else this.reserved.delete(task.res.shard);
    delete task.res;
  }

  /**
   * Choose the shard for a file and reserve room in it. When the open shard can't take the file,
   * seal it and roll over to a new data repo. A file always lives in one shard; a file bigger than
   * the cap gets a fresh shard to itself. Serialized so parallel files don't create two shards.
   */
  private pickShard(task: Task, bytes: number): Promise<string> {
    const run = this.shardLock.then(async () => {
      const root = this.o.manifest.getRoot();
      const cap = root.settings.shardCapBytes;
      const open =
        [...root.shards].reverse().find((s) => !s.sealed) ?? root.shards[root.shards.length - 1];
      if (!open) throw new Error('vault has no data repository');
      const used = open.bytesUsed + (this.reserved.get(open.repo) ?? 0);
      let repo = open.repo;
      if (this.o.createShard && used > 0 && used + bytes > cap) {
        const n = Math.max(...root.shards.map((s) => Number.parseInt(s.id, 10) || 0)) + 1;
        repo = await this.o.createShard(n);
        const id = String(n).padStart(4, '0');
        const ts = this.now().toISOString();
        await this.o.manifest.edit([], (r) => ({
          ...r,
          shards: [
            ...r.shards.map((s) => (s.id === open.id ? { ...s, sealed: true } : s)),
            ...(r.shards.some((s) => s.id === id)
              ? []
              : [{ id, repo, createdAt: ts, bytesUsed: 0, sealed: false }]),
          ],
        }));
      }
      this.reserved.set(repo, (this.reserved.get(repo) ?? 0) + bytes);
      task.res = { shard: repo, bytes };
      return repo;
    });
    this.shardLock = run.catch(() => undefined);
    return run;
  }

  private async process(task: Task): Promise<void> {
    const { item, file } = task;
    const { gh, owner, manifest, media, encryptor, unlocked } = this.o;
    item.status = 'preparing';
    this.emit();

    const head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
    const classified = classify(head, file.type, file.name);
    const sha256 = await media.sha256(file);
    await this.gate(task);
    if (manifest.findBySha256(sha256) || this.inFlightSha.has(sha256)) {
      item.status = 'duplicate';
      await this.o.jobs.remove([task.fingerprint]);
      return;
    }
    this.inFlightSha.add(sha256);
    try {
      let info: MediaInfo = {};
      try {
        info = await media.analyze(file, classified);
      } catch {
        // No thumbnail/metadata is not fatal: the original is still stored.
      }

      // Space Saver (opt-in, lossy): store an AVIF instead of the original if it's ≥ 5% smaller.
      let payload: Blob = file;
      let name = file.name;
      let mime = classified.mime;
      let lossy: { from: string; to: string; quality: number } | undefined;
      if (manifest.getRoot().settings.spaceSaver && media.toAvif && SPACE_SAVER_TYPES.has(mime)) {
        const avif = await media.toAvif(file, classified).catch(() => null);
        await this.gate(task);
        if (avif && worthCompressing(file.size, avif.length)) {
          payload = new Blob([new Uint8Array(avif)], { type: 'image/avif' });
          name = `${file.name.replace(/\.[^.]*$/, '')}.avif`;
          lossy = { from: mime, to: 'image/avif', quality: SPACE_SAVER_QUALITY };
          mime = 'image/avif';
          item.uploaded += file.size - payload.size; // the saved part counts as done
        }
      }

      const fileId = newFileId();
      const key = await fileKey(unlocked.dek, fileId);
      const compression = effectiveCompression(mime, name);
      const chunkSize = manifest.getRoot().settings.chunkSize || CHUNK_SIZE.default;
      const shard = await this.pickShard(task, payload.size);
      const total = chunkCount(payload.size, chunkSize);
      const chunks: ChunkRef[] = new Array<ChunkRef>(total);
      const chunkPaths: { path: string; sha: string }[] = [];
      item.fileId = fileId;
      item.status = 'uploading';
      this.emit();

      let next = 0;
      const worker = async () => {
        while (next < total) {
          const i = next++;
          await this.gate(task);
          const enc = await encryptor.encrypt(payload, i, { key, fileId, chunkSize, compression });
          await this.gate(task);
          const path = newObjectPath('chunk');
          const blobSha = await gh.createBlob(owner, shard, enc.bytes);
          chunks[i] = {
            i,
            shard,
            path,
            blobSha,
            encSize: enc.encSize,
            plainSize: enc.plainSize,
            compressed: enc.compressed,
          };
          chunkPaths.push({ path, sha: blobSha });
          item.uploaded += enc.plainSize;
          item.stored += enc.encSize;
          item.compressed ||= enc.compressed;
          this.emit();
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.conc.chunksPerFile, total) }, worker));
      await this.gate(task);

      const ts = this.now().toISOString();
      const entry: FileEntry = {
        id: fileId,
        name,
        mime,
        kind: classified.kind,
        size: payload.size,
        sha256,
        uploadedAt: ts,
        updatedAt: ts,
        albumIds: [],
        favorite: false,
        transform: { compression, ...(lossy ? { lossy } : {}) },
        chunkSize,
        chunks,
        ...(info.capturedAt ? { capturedAt: info.capturedAt } : {}),
        ...(info.width ? { width: info.width } : {}),
        ...(info.height ? { height: info.height } : {}),
        ...(info.durationSec ? { durationSec: info.durationSec } : {}),
      };
      const thumbs: PackInput[] = [];
      if (info.thumb || info.preview) {
        const tk = await thumbKey(unlocked.dek, fileId);
        if (info.thumb) thumbs.push({ fileId, kind: 'thumb', key: tk, data: info.thumb });
        if (info.preview) thumbs.push({ fileId, kind: 'preview', key: tk, data: info.preview });
      }
      item.status = 'committing';
      this.ready.push({ task, entry, chunkPaths, thumbs, shard, stored: item.stored });
      this.readyBytes += item.stored;
      this.emit();
      this.maybeFlush();
    } finally {
      this.inFlightSha.delete(sha256);
    }
  }

  private maybeFlush(): void {
    if (this.ready.length >= this.batch.files || this.readyBytes >= this.batch.bytes) {
      void this.flush();
    } else if (!this.batchTimer) {
      this.batchTimer = setTimeout(() => void this.flush(), this.batch.ms);
    }
  }

  /** Serialized: one data commit + one manifest commit per batch and shard. */
  private flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      if (this.batchTimer) clearTimeout(this.batchTimer);
      this.batchTimer = null;
      const batch = this.ready.splice(0).filter((r) => !r.task.cancelled);
      this.readyBytes = 0;
      if (!batch.length) return;
      const byShard = new Map<string, Ready[]>();
      for (const r of batch) byShard.set(r.shard, [...(byShard.get(r.shard) ?? []), r]);
      for (const [shard, group] of byShard) {
        try {
          await this.commitGroup(shard, group);
          group.forEach((r) => (r.task.item.status = 'done'));
          await this.o.jobs.remove(group.map((r) => r.task.fingerprint));
        } catch (e) {
          for (const r of group) {
            r.task.item.status = 'error';
            r.task.item.error = e instanceof Error ? e.message : 'Commit failed';
          }
        } finally {
          group.forEach((r) => this.release(r.task));
        }
      }
      this.emit();
    });
    return this.flushing;
  }

  private async commitGroup(shard: string, group: Ready[]): Promise<void> {
    const { gh, owner, manifest } = this.o;
    const changes = group.flatMap((r) => r.chunkPaths);
    let packBytes = 0;
    const records = group.flatMap((r) => r.thumbs);
    if (records.length) {
      const pack = await buildPack(records);
      const packPath = newObjectPath('thumbs');
      const packSha = await gh.createBlob(owner, shard, pack.bytes);
      packBytes = pack.bytes.length;
      changes.push({ path: packPath, sha: packSha });
      for (const e of pack.entries) {
        const r = group.find((g) => g.entry.id === e.fileId);
        if (r)
          r.entry[e.kind] = { shard, pack: packPath, packSha, offset: e.offset, length: e.length };
      }
    }
    // 1. Data first: chunks and pack become durable in the shard.
    await gh.commitTree(owner, shard, async () => ({
      changes,
      message: `rv: add ${changes.length} objects`,
    }));
    // 2. Then the manifest points at them.
    const added = group.reduce((n, r) => n + r.stored, 0) + packBytes;
    await manifest.edit(
      group.map((r) => r.entry),
      (root) => ({
        ...root,
        shards: root.shards.map((s) =>
          s.repo === shard ? { ...s, bytesUsed: s.bytesUsed + added } : s,
        ),
      }),
    );
  }
}
