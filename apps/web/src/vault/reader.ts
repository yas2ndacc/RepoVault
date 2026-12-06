/**
 * Read path (SPEC §9): thumbnails from packs and full originals, decrypted on demand into
 * `blob:` URLs. Encrypted packs/chunks are cached by blob SHA; decrypted URLs are kept in a small
 * LRU and revoked on eviction and on lock.
 */
import {
  type Codec,
  type FileEntry,
  type UnlockedVault,
  concat,
  decryptChunk,
  fileKey,
  gzipCodec,
  openPackRecord,
  thumbKey,
} from '@repovault/core';
import type { GitHubClient } from '@repovault/github';
import type { BlobCache } from './cache';
import { lazyZstd } from './zstd';

const URL_CAP = 400;

function sniffImageType(b: Uint8Array): string {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  return 'image/webp';
}

export class VaultReader {
  private blobs = new Map<string, Promise<Uint8Array>>();
  private urls = new Map<string, string>();
  /** Decompressors for stored chunks (zstd is added lazily once loaded). */
  codecs: Codec[] = [gzipCodec, lazyZstd];

  constructor(
    private readonly gh: GitHubClient,
    private readonly owner: string,
    private readonly unlocked: UnlockedVault,
    private readonly cache: BlobCache,
  ) {}

  /** Encrypted object by SHA: memory → IndexedDB → GitHub. Concurrent callers share one fetch. */
  private object(shard: string, sha: string): Promise<Uint8Array> {
    let p = this.blobs.get(sha);
    if (!p) {
      p = (async () => {
        const hit = await this.cache.get(sha);
        if (hit) return hit;
        const bytes = await this.gh.getBlob(this.owner, shard, sha);
        await this.cache.put(sha, bytes);
        return bytes;
      })();
      p.catch(() => this.blobs.delete(sha));
      this.blobs.set(sha, p);
      if (this.blobs.size > 12) this.blobs.delete(this.blobs.keys().next().value as string);
    }
    return p;
  }

  private remember(key: string, url: string): string {
    this.urls.set(key, url);
    while (this.urls.size > URL_CAP) {
      const [oldKey, oldUrl] = this.urls.entries().next().value as [string, string];
      URL.revokeObjectURL(oldUrl);
      this.urls.delete(oldKey);
    }
    return url;
  }

  /** Decrypted thumbnail or preview as a blob: URL, or null if the file has none. */
  async imageUrl(e: FileEntry, kind: 'thumb' | 'preview' = 'thumb'): Promise<string | null> {
    const ref = e[kind];
    if (!ref) return null;
    const cacheKey = `${e.id}:${kind}`;
    const known = this.urls.get(cacheKey);
    if (known) return known;
    const pack = await this.object(ref.shard, ref.packSha);
    const bytes = await openPackRecord(
      pack,
      { fileId: e.id, kind, offset: ref.offset, length: ref.length },
      await thumbKey(this.unlocked.dek, e.id),
    );
    return this.remember(
      cacheKey,
      URL.createObjectURL(new Blob([bytes], { type: sniffImageType(bytes) })),
    );
  }

  /** One decrypted chunk (for streaming). Verified like every read: tampering throws. */
  async chunk(e: FileEntry, index: number): Promise<Uint8Array> {
    const c = e.chunks.find((x) => x.i === index);
    if (!c) throw new Error(`chunk ${index} missing`);
    const enc = await this.object(c.shard, c.blobSha);
    return decryptChunk(enc, c.i, {
      key: await fileKey(this.unlocked.dek, e.id),
      fileId: e.id,
      total: e.chunks.length,
      compression: e.transform.compression,
      codecs: this.codecs,
    });
  }

  /** Warm the encrypted cache for a chunk (streaming read-ahead). */
  async prefetch(e: FileEntry, index: number): Promise<void> {
    const c = e.chunks.find((x) => x.i === index);
    if (c) await this.object(c.shard, c.blobSha).catch(() => undefined);
  }

  /** The whole original, decrypted (fine for photos and moderate files; Phase 4 streams video). */
  async original(e: FileEntry, onProgress?: (done: number, total: number) => void): Promise<Blob> {
    const key = await fileKey(this.unlocked.dek, e.id);
    const parts: Uint8Array[] = new Array<Uint8Array>(e.chunks.length);
    let done = 0;
    let next = 0;
    const worker = async () => {
      while (next < e.chunks.length) {
        const c = e.chunks[next++];
        if (!c) break;
        const enc = await this.object(c.shard, c.blobSha);
        parts[c.i] = await decryptChunk(enc, c.i, {
          key,
          fileId: e.id,
          total: e.chunks.length,
          compression: e.transform.compression,
          codecs: this.codecs,
        });
        done += c.plainSize;
        onProgress?.(done, e.size);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, e.chunks.length) }, worker));
    return new Blob([concat(...parts)], { type: e.mime });
  }

  async originalUrl(
    e: FileEntry,
    onProgress?: (done: number, total: number) => void,
  ): Promise<string> {
    const cacheKey = `${e.id}:original`;
    const known = this.urls.get(cacheKey);
    if (known) return known;
    return this.remember(cacheKey, URL.createObjectURL(await this.original(e, onProgress)));
  }

  /** Lock: revoke every decrypted URL and drop in-memory ciphertext. */
  dispose(): void {
    this.urls.forEach((u) => URL.revokeObjectURL(u));
    this.urls.clear();
    this.blobs.clear();
  }
}
