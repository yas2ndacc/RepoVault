/**
 * Local caches (SPEC §7, §9). Everything stored here is CIPHERTEXT exactly as it sits on GitHub,
 * keyed by its git blob SHA, so the cache is safe to keep across locks and never goes stale.
 * Interrupted-upload records hold only SHA-256 fingerprints (no names or sizes).
 */
import { type IDBPDatabase, openDB } from 'idb';

export interface BlobCache {
  get(sha: string): Promise<Uint8Array | undefined>;
  put(sha: string, bytes: Uint8Array): Promise<void>;
}

export interface JobStore {
  /** Fingerprints of files queued but not yet committed. */
  pending(): Promise<string[]>;
  add(fingerprints: string[]): Promise<void>;
  remove(fingerprints: string[]): Promise<void>;
}

export class MemoryBlobCache implements BlobCache {
  readonly map = new Map<string, Uint8Array>();
  async get(sha: string) {
    return this.map.get(sha);
  }
  async put(sha: string, bytes: Uint8Array) {
    this.map.set(sha, bytes);
  }
}

export class MemoryJobStore implements JobStore {
  readonly set = new Set<string>();
  async pending() {
    return [...this.set];
  }
  async add(f: string[]) {
    f.forEach((x) => this.set.add(x));
  }
  async remove(f: string[]) {
    f.forEach((x) => this.set.delete(x));
  }
}

type Schema = {
  blobs: {
    key: string;
    value: { sha: string; bytes: Uint8Array; size: number; at: number };
    indexes: { at: number };
  };
  jobs: { key: string; value: { fp: string; at: number } };
};

const DEFAULT_CAP = 500 * 1024 * 1024; // SPEC §9

/** IndexedDB cache with LRU eviction by last access. One database per GitHub login + prefix. */
export class IdbStore implements BlobCache, JobStore {
  private db: Promise<IDBPDatabase<Schema>>;
  private size = -1;

  constructor(
    name: string,
    private readonly cap = DEFAULT_CAP,
  ) {
    this.db = openDB<Schema>(`rv-${name}`, 1, {
      upgrade(db) {
        db.createObjectStore('blobs', { keyPath: 'sha' }).createIndex('at', 'at');
        db.createObjectStore('jobs', { keyPath: 'fp' });
      },
    });
  }

  async get(sha: string): Promise<Uint8Array | undefined> {
    const db = await this.db;
    const rec = await db.get('blobs', sha);
    if (!rec) return undefined;
    void db.put('blobs', { ...rec, at: Date.now() }); // touch for LRU; best effort
    return rec.bytes;
  }

  async put(sha: string, bytes: Uint8Array): Promise<void> {
    if (bytes.length > this.cap / 4) return; // never let one object flush the cache
    const db = await this.db;
    await db.put('blobs', { sha, bytes, size: bytes.length, at: Date.now() });
    if (this.size < 0) {
      this.size = 0;
      for (const r of await db.getAll('blobs')) this.size += r.size;
    } else this.size += bytes.length;
    if (this.size > this.cap) await this.evict(db);
  }

  private async evict(db: IDBPDatabase<Schema>): Promise<void> {
    const tx = db.transaction('blobs', 'readwrite');
    let cursor = await tx.store.index('at').openCursor();
    while (cursor && this.size > this.cap * 0.8) {
      this.size -= cursor.value.size;
      await cursor.delete();
      cursor = await cursor.continue();
    }
    await tx.done;
  }

  async pending(): Promise<string[]> {
    return (await (await this.db).getAllKeys('jobs')).map(String);
  }

  async add(fps: string[]): Promise<void> {
    const tx = (await this.db).transaction('jobs', 'readwrite');
    await Promise.all([...fps.map((fp) => tx.store.put({ fp, at: Date.now() })), tx.done]);
  }

  async remove(fps: string[]): Promise<void> {
    const tx = (await this.db).transaction('jobs', 'readwrite');
    await Promise.all([...fps.map((fp) => tx.store.delete(fp)), tx.done]);
  }
}
