import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  type FileEntry,
  FormatError,
  IntegrityError,
  type Partition,
  ROOT_PATH,
  type Root,
  UnsupportedError,
  canonicalJson,
  conflictingPartitions,
  emptyPartition,
  emptyRoot,
  importAesKey,
  mergeFileEntry,
  mergeFiles,
  mergePartition,
  mergeRoot,
  openManifestObject,
  parseHeader,
  parsePartition,
  parseRoot,
  partitionKey,
  partitionPath,
  sealManifestObject,
} from '../src/index';
import { seededRng } from './helpers';

// ----- arbitraries: small domains so collisions (the interesting case) are frequent -----
const ts = fc.constantFrom(
  '2026-01-01T00:00:00.000Z',
  '2026-01-02T00:00:00.000Z',
  '2026-06-01T12:00:00.000Z',
  '2026-12-06T00:00:00.000Z',
);
const id = fc.constantFrom('a', 'b', 'c', 'd').map((c) => c.repeat(32));

const arbEntry: fc.Arbitrary<FileEntry> = fc.record(
  {
    id,
    name: fc.constantFrom('x.jpg', 'y.png', 'z.csv'),
    mime: fc.constant('image/jpeg'),
    kind: fc.constantFrom('image', 'video', 'other'),
    size: fc.nat(1000),
    sha256: fc.constant('0'.repeat(64)),
    uploadedAt: ts,
    updatedAt: ts,
    albumIds: fc.array(fc.constantFrom('al1', 'al2'), { maxLength: 2 }),
    favorite: fc.boolean(),
    deletedAt: fc.option(ts, { nil: undefined }),
    purgedAt: fc.option(ts, { nil: undefined }),
    transform: fc.constant({ compression: 'none' as const }),
    chunkSize: fc.constant(8388608),
    chunks: fc.constant([]),
  },
  {
    requiredKeys: [
      'id',
      'name',
      'mime',
      'kind',
      'size',
      'sha256',
      'uploadedAt',
      'updatedAt',
      'albumIds',
      'favorite',
      'transform',
      'chunkSize',
      'chunks',
    ],
  },
) as fc.Arbitrary<FileEntry>;

const arbFiles = fc.array(arbEntry, { maxLength: 6 }).map((es) => {
  const out: Record<string, FileEntry> = {};
  for (const e of es) out[e.id] = out[e.id] ? mergeFileEntry(out[e.id]!, e) : e;
  return out;
});

const uniqBy = <T>(xs: T[], k: (x: T) => string) => [...new Map(xs.map((x) => [k(x), x])).values()];

const arbRoot: fc.Arbitrary<Root> = fc.record({
  version: fc.constant(1 as const),
  rev: fc.nat(10),
  updatedAt: ts,
  shards: fc
    .array(
      fc.record({
        id: fc.constantFrom('0001', '0002'),
        repo: fc.constantFrom('repovault-data-0001', 'repovault-data-0002'),
        createdAt: ts,
        bytesUsed: fc.nat(1000),
        sealed: fc.boolean(),
      }),
      { maxLength: 3 },
    )
    .map((s) => uniqBy(s, (x) => x.id)),
  partitions: fc
    .array(
      fc.record({
        key: fc.constantFrom('2026-01', '2026-02'),
        path: fc.constant('manifest/files/x.enc'),
        blobSha: fc.constantFrom('sha1', 'sha2', 'sha3'),
        count: fc.nat(5),
        bytes: fc.nat(5),
      }),
      { maxLength: 3 },
    )
    .map((p) => uniqBy(p, (x) => x.key)),
  albums: fc
    .array(
      fc.record(
        {
          id: fc.constantFrom('al1', 'al2'),
          name: fc.constantFrom('Trip', 'Pets'),
          createdAt: ts,
          updatedAt: ts,
          deletedAt: fc.option(ts, { nil: undefined }),
        },
        { requiredKeys: ['id', 'name', 'createdAt', 'updatedAt'] },
      ),
      { maxLength: 3 },
    )
    .map((a) => uniqBy(a, (x) => x.id)),
  settings: fc.record({
    chunkSize: fc.constantFrom(4194304, 8388608),
    shardCapBytes: fc.constant(838860800),
    spaceSaver: fc.boolean(),
  }),
}) as fc.Arbitrary<Root>;

/** Merge output is canonically sorted; compare canonically so input order doesn't matter. */
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const normRoot = (r: Root) => mergeRoot(r, r);

describe('merge laws (fast-check)', () => {
  it('file maps: commutative, associative, idempotent', () => {
    fc.assert(
      fc.property(arbFiles, arbFiles, arbFiles, (a, b, c) => {
        expect(same(mergeFiles(a, b), mergeFiles(b, a))).toBe(true);
        expect(same(mergeFiles(mergeFiles(a, b), c), mergeFiles(a, mergeFiles(b, c)))).toBe(true);
        expect(same(mergeFiles(a, a), a)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it('roots: commutative, associative, idempotent', () => {
    fc.assert(
      fc.property(arbRoot, arbRoot, arbRoot, (a, b, c) => {
        expect(same(mergeRoot(a, b), mergeRoot(b, a))).toBe(true);
        expect(same(mergeRoot(mergeRoot(a, b), c), mergeRoot(a, mergeRoot(b, c)))).toBe(true);
        expect(same(mergeRoot(a, a), normRoot(a))).toBe(true);
        expect(same(mergeRoot(normRoot(a), normRoot(a)), normRoot(a))).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it('merging never loses a file id', () => {
    fc.assert(
      fc.property(arbFiles, arbFiles, (a, b) => {
        const m = mergeFiles(a, b);
        for (const k of [...Object.keys(a), ...Object.keys(b)]) expect(m[k]).toBeDefined();
      }),
    );
  });
});

describe('merge semantics', () => {
  const base: FileEntry = {
    id: 'a'.repeat(32),
    name: 'x.jpg',
    mime: 'image/jpeg',
    kind: 'image',
    size: 1,
    sha256: '0'.repeat(64),
    uploadedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    albumIds: [],
    favorite: false,
    transform: { compression: 'none' },
    chunkSize: 8388608,
    chunks: [],
  };
  it('latest updatedAt wins', () => {
    const fav = { ...base, favorite: true, updatedAt: '2026-02-01T00:00:00.000Z' };
    expect(mergeFileEntry(base, fav).favorite).toBe(true);
    expect(mergeFileEntry(fav, base).favorite).toBe(true);
  });
  it('tombstones are sticky against later edits from a stale device', () => {
    const purged = {
      ...base,
      purgedAt: '2026-02-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
    };
    const staleEdit = { ...base, favorite: true, updatedAt: '2026-03-01T00:00:00.000Z' };
    expect(mergeFileEntry(purged, staleEdit).purgedAt).toBeDefined();
    expect(mergeFileEntry(staleEdit, purged).purgedAt).toBeDefined();
  });
  it('shards: max bytesUsed, sealed is sticky; settings follow the newer root', () => {
    const r1 = emptyRoot(
      { chunkSize: 8388608, shardCapBytes: 1, spaceSaver: false },
      '2026-01-01T00:00:00.000Z',
    );
    const r2: Root = {
      ...r1,
      updatedAt: '2026-02-01T00:00:00.000Z',
      rev: 3,
      settings: { ...r1.settings, spaceSaver: true },
      shards: [
        {
          id: '0001',
          repo: 'r',
          createdAt: '2026-01-01T00:00:00.000Z',
          bytesUsed: 5,
          sealed: false,
        },
      ],
    };
    const r1b: Root = {
      ...r1,
      shards: [
        {
          id: '0001',
          repo: 'r',
          createdAt: '2026-01-01T00:00:00.000Z',
          bytesUsed: 9,
          sealed: true,
        },
      ],
    };
    const m = mergeRoot(r1b, r2);
    expect(m.rev).toBe(3);
    expect(m.settings.spaceSaver).toBe(true);
    expect(m.shards[0]).toMatchObject({ bytesUsed: 9, sealed: true });
  });
  it('reports partitions whose blobs diverged', () => {
    const r = emptyRoot({ chunkSize: 1, shardCapBytes: 1, spaceSaver: false }, 't');
    const p = (key: string, blobSha: string) => ({
      key,
      path: partitionPath(key),
      blobSha,
      count: 1,
      bytes: 1,
    });
    const a = { ...r, partitions: [p('2026-01', 'x'), p('2026-02', 'y'), p('2026-03', 'z')] };
    const b = { ...r, partitions: [p('2026-02', 'y2'), p('2026-01', 'x')] };
    expect(conflictingPartitions(a, b)).toEqual(['2026-02']);
    expect(
      mergePartition(emptyPartition(), { version: 1, files: { [base.id]: base } }).files[base.id],
    ).toEqual(base);
  });
});

describe('paths and validation', () => {
  it('partitions by upload month', () => {
    expect(partitionKey('2026-12-06T10:00:00.000Z')).toBe('2026-12');
    expect(partitionPath('2026-12')).toBe('manifest/files/2026-12.enc');
    expect(() => partitionKey('yesterday')).toThrow(FormatError);
    expect(() => partitionPath('../../x')).toThrow(FormatError);
  });
  it('parses roots and partitions, rejecting junk and future versions', () => {
    const r = emptyRoot({ chunkSize: 1, shardCapBytes: 1, spaceSaver: false }, 't');
    expect(parseRoot(JSON.parse(JSON.stringify(r)))).toEqual(r);
    expect(() => parseRoot([])).toThrow(FormatError);
    expect(() => parseRoot({ ...r, version: 2 })).toThrow(UnsupportedError);
    expect(() => parseRoot({ ...r, shards: null })).toThrow(FormatError);
    const p: Partition = emptyPartition();
    expect(parsePartition(p)).toEqual(p);
    expect(() => parsePartition('x')).toThrow(FormatError);
    expect(() => parsePartition({ version: 9, files: {} })).toThrow(UnsupportedError);
    expect(() => parsePartition({ version: 1 })).toThrow(FormatError);
    expect(() => parsePartition({ version: 1, files: { a: { id: 'b' } } })).toThrow(FormatError);
  });
  it('canonicalJson sorts keys and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: [undefined, { d: undefined, c: null }] })).toBe(
      '{"a":[null,{"c":null}],"b":1}',
    );
  });
});

describe('manifest envelope', () => {
  let key: CryptoKey;
  beforeAll(async () => {
    key = await importAesKey(seededRng(10)(32));
  });

  it('round-trips, gzipping large manifests', async () => {
    const big = {
      version: 1,
      files: Object.fromEntries(
        Array.from({ length: 50 }, (_, i) => [String(i), { n: 'same-ish entry' }]),
      ),
    };
    const sealed = await sealManifestObject(key, 'manifest/files/2026-12.enc', big);
    expect(parseHeader(sealed).compressed).toBe(true);
    expect(await openManifestObject(key, 'manifest/files/2026-12.enc', sealed)).toEqual(big);
    const tiny = await sealManifestObject(key, ROOT_PATH, { v: 1 }, { rng: seededRng(1) });
    expect(parseHeader(tiny).compressed).toBe(false);
    expect(await openManifestObject(key, ROOT_PATH, tiny)).toEqual({ v: 1 });
  });

  it('is bound to its path: a partition copied over another path fails', async () => {
    const sealed = await sealManifestObject(key, 'manifest/files/2026-11.enc', {
      version: 1,
      files: {},
    });
    await expect(openManifestObject(key, 'manifest/files/2026-12.enc', sealed)).rejects.toThrow(
      IntegrityError,
    );
  });

  it('rejects authenticated-but-non-JSON content', async () => {
    const { encodeRvc1, utf8 } = await import('../src/index');
    const raw = utf8('not json{');
    const obj = await encodeRvc1(key, utf8(ROOT_PATH), raw, {
      index: 0,
      total: 1,
      plainLength: raw.length,
      compressed: false,
    });
    await expect(openManifestObject(key, ROOT_PATH, obj)).rejects.toThrow(IntegrityError);
    const bad = new Uint8Array([0xff, 0xfe]);
    const obj2 = await encodeRvc1(key, utf8(ROOT_PATH), bad, {
      index: 0,
      total: 1,
      plainLength: 2,
      compressed: false,
    });
    await expect(openManifestObject(key, ROOT_PATH, obj2)).rejects.toThrow(FormatError);
  });
});
