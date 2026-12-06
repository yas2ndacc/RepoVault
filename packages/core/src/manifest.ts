/**
 * Manifest types, encrypted envelope and conflict-free merge (SPEC §7, FORMAT.md §6).
 *
 * Merge is a join on a total order per record, so it's commutative, associative and idempotent
 * (property-tested). Ties are broken by canonical JSON, so the result never depends on argument
 * order.
 */
import { type Rng, fromUtf8, utf8 } from './bytes';
import { gzipCodec, type CompressionAlg, worthCompressing } from './compression';
import { FormatError, IntegrityError, UnsupportedError } from './errors';
import { decodeRvc1, encodeRvc1 } from './rvc1';

export type FileKind = 'image' | 'video' | 'audio' | 'document' | 'other';

export type Shard = {
  id: string;
  repo: string;
  createdAt: string;
  bytesUsed: number;
  sealed: boolean;
};
export type PartitionRef = {
  key: string;
  path: string;
  blobSha: string;
  count: number;
  bytes: number;
};
export type Album = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
  coverFileId?: string;
};
export type Settings = { chunkSize: number; shardCapBytes: number; spaceSaver: boolean };

export type Root = {
  version: 1;
  rev: number;
  updatedAt: string;
  shards: Shard[];
  partitions: PartitionRef[];
  albums: Album[];
  settings: Settings;
};

export type PackRef = {
  shard: string;
  pack: string;
  packSha: string;
  offset: number;
  length: number;
};

export type ChunkRef = {
  i: number;
  shard: string;
  path: string;
  blobSha: string;
  encSize: number;
  plainSize: number;
  compressed: boolean;
};

export type FileEntry = {
  id: string;
  name: string;
  mime: string;
  kind: FileKind;
  size: number;
  sha256: string;
  capturedAt?: string;
  uploadedAt: string;
  updatedAt: string;
  width?: number;
  height?: number;
  durationSec?: number;
  albumIds: string[];
  favorite: boolean;
  deletedAt?: string;
  purgedAt?: string;
  transform: {
    compression: CompressionAlg;
    level?: number;
    lossy?: { from: string; to: string; quality: number };
  };
  chunkSize: number;
  chunks: ChunkRef[];
  thumb?: PackRef;
  preview?: PackRef;
};

export type Partition = { version: 1; files: Record<string, FileEntry> };

// ---------------------------------------------------------------------------------------------
// Paths and constructors
// ---------------------------------------------------------------------------------------------

export const ROOT_PATH = 'manifest/root.enc';

/** Partition key = upload month, UTC: "YYYY-MM". */
export function partitionKey(uploadedAt: string): string {
  const m = /^(\d{4})-(\d{2})-/.exec(uploadedAt);
  if (!m) throw new FormatError('uploadedAt must be ISO-8601');
  return `${m[1]}-${m[2]}`;
}

export function partitionPath(key: string): string {
  if (!/^\d{4}-\d{2}$/.test(key)) throw new FormatError('bad partition key');
  return `manifest/files/${key}.enc`;
}

export function emptyRoot(settings: Settings, now: string): Root {
  return { version: 1, rev: 0, updatedAt: now, shards: [], partitions: [], albums: [], settings };
}

export function emptyPartition(): Partition {
  return { version: 1, files: {} };
}

// ---------------------------------------------------------------------------------------------
// Canonical JSON + ordering
// ---------------------------------------------------------------------------------------------

/** JSON with object keys sorted and `undefined` dropped. Deterministic for tie-breaking. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

type Rank = readonly (string | number)[];

function compareRank(a: Rank, b: Rank): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? '';
    const y = b[i] ?? '';
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

function maxBy<T>(a: T, b: T, rank: (v: T) => Rank): T {
  return compareRank(rank(a), rank(b)) >= 0 ? a : b;
}

function mergeById<T>(
  a: readonly T[],
  b: readonly T[],
  id: (v: T) => string,
  pick: (x: T, y: T) => T,
): T[] {
  const out = new Map<string, T>();
  for (const v of [...a, ...b]) {
    const k = id(v);
    const prev = out.get(k);
    out.set(k, prev === undefined ? v : pick(prev, v));
  }
  return [...out.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([, v]) => v);
}

// ---------------------------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------------------------

/**
 * Tombstones are sticky: once a file is purged its chunks are gone from the shard tree, so an
 * older device editing the entry (favorite, album) must not resurrect it. Otherwise LWW on
 * `updatedAt`. See DECISIONS ADR-010.
 */
export function mergeFileEntry(a: FileEntry, b: FileEntry): FileEntry {
  return maxBy(a, b, (e) => [e.purgedAt ? 1 : 0, e.purgedAt ?? '', e.updatedAt, canonicalJson(e)]);
}

export function mergeFiles(
  a: Readonly<Record<string, FileEntry>>,
  b: Readonly<Record<string, FileEntry>>,
): Record<string, FileEntry> {
  const out: Record<string, FileEntry> = {};
  for (const id of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const x = a[id];
    const y = b[id];
    out[id] = x && y ? mergeFileEntry(x, y) : ((x ?? y) as FileEntry);
  }
  return out;
}

export function mergePartition(a: Partition, b: Partition): Partition {
  return { version: 1, files: mergeFiles(a.files, b.files) };
}

function mergeShard(a: Shard, b: Shard): Shard {
  return {
    id: a.id,
    repo: a.repo > b.repo ? a.repo : b.repo,
    createdAt: a.createdAt < b.createdAt ? a.createdAt : b.createdAt,
    bytesUsed: Math.max(a.bytesUsed, b.bytesUsed),
    sealed: a.sealed || b.sealed,
  };
}

/**
 * Merge two roots. Partition pointers whose content differs are resolved by the caller: merge the
 * two partition objects with mergePartition, re-upload, and point the root at the new blob.
 */
export function mergeRoot(a: Root, b: Root): Root {
  const newer = maxBy(a, b, (r) => [r.updatedAt, canonicalJson(r.settings)]);
  return {
    version: 1,
    rev: Math.max(a.rev, b.rev),
    updatedAt: a.updatedAt > b.updatedAt ? a.updatedAt : b.updatedAt,
    shards: mergeById(a.shards, b.shards, (s) => s.id, mergeShard),
    partitions: mergeById(
      a.partitions,
      b.partitions,
      (p) => p.key,
      (x, y) => maxBy(x, y, (p) => [p.count, p.bytes, canonicalJson(p)]),
    ),
    albums: mergeById(
      a.albums,
      b.albums,
      (al) => al.id,
      (x, y) => maxBy(x, y, (al) => [al.updatedAt, canonicalJson(al)]),
    ),
    settings: newer.settings,
  };
}

/** Partition keys whose blob differs between two roots: these need a content merge. */
export function conflictingPartitions(a: Root, b: Root): string[] {
  const bByKey = new Map(b.partitions.map((p) => [p.key, p.blobSha]));
  return a.partitions
    .filter((p) => bByKey.has(p.key) && bByKey.get(p.key) !== p.blobSha)
    .map((p) => p.key)
    .sort();
}

// ---------------------------------------------------------------------------------------------
// Validation (decrypted content is authenticated, so this checks shape and version only)
// ---------------------------------------------------------------------------------------------

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseRoot(v: unknown): Root {
  if (!isObj(v)) throw new FormatError('root is not an object');
  if (v.version !== 1)
    throw new UnsupportedError(`unsupported manifest version ${String(v.version)}`);
  if (
    typeof v.rev !== 'number' ||
    typeof v.updatedAt !== 'string' ||
    !Array.isArray(v.shards) ||
    !Array.isArray(v.partitions) ||
    !Array.isArray(v.albums) ||
    !isObj(v.settings)
  ) {
    throw new FormatError('root is missing fields');
  }
  return v as unknown as Root;
}

export function parsePartition(v: unknown): Partition {
  if (!isObj(v)) throw new FormatError('partition is not an object');
  if (v.version !== 1)
    throw new UnsupportedError(`unsupported partition version ${String(v.version)}`);
  if (!isObj(v.files)) throw new FormatError('partition is missing files');
  for (const [id, e] of Object.entries(v.files)) {
    if (!isObj(e) || e.id !== id || !Array.isArray(e.chunks) || typeof e.updatedAt !== 'string') {
      throw new FormatError('bad file entry');
    }
  }
  return v as unknown as Partition;
}

// ---------------------------------------------------------------------------------------------
// Encrypted envelope: RVC1, single chunk, AAD context = UTF-8 repo path; gzip if it saves ≥ 5%.
// ---------------------------------------------------------------------------------------------

export async function sealManifestObject(
  key: CryptoKey,
  path: string,
  value: unknown,
  opts: { rng?: Rng; nonce?: Uint8Array } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const json = utf8(canonicalJson(value));
  const gz = await gzipCodec.compress(json);
  const compressed = worthCompressing(json.length, gz.length);
  return encodeRvc1(key, utf8(path), compressed ? gz : json, {
    index: 0,
    total: 1,
    plainLength: json.length,
    compressed,
    ...(opts.rng ? { rng: opts.rng } : {}),
    ...(opts.nonce ? { nonce: opts.nonce } : {}),
  });
}

export async function openManifestObject(
  key: CryptoKey,
  path: string,
  bytes: Uint8Array,
): Promise<unknown> {
  const { header, payload } = await decodeRvc1(key, utf8(path), bytes, { index: 0, total: 1 });
  const json = header.compressed
    ? await gzipCodec.decompress(payload, header.plainLength)
    : payload;
  try {
    return JSON.parse(fromUtf8(json));
  } catch (e) {
    if (e instanceof FormatError) throw e;
    throw new IntegrityError('manifest is not JSON');
  }
}
