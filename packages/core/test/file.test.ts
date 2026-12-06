import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  CHUNK_SIZE,
  type Codec,
  IntegrityError,
  InvalidArgumentError,
  UnsupportedError,
  blobSource,
  bytesSource,
  chunkCount,
  chunkIndexForOffset,
  concat,
  decryptChunk,
  decryptFile,
  encryptChunkAt,
  encryptFile,
  equal,
  gzipCodec,
  importAesKey,
  parseHeader,
  secureRandom,
  utf8,
  validateChunkSize,
} from '../src/index';
import { FILE_A, FILE_B, collect, seededRng } from './helpers';

let key: CryptoKey;
beforeAll(async () => {
  key = await importAesKey(seededRng(3)(32));
});

async function roundTrip(data: Uint8Array, chunkSize: number, codec: Codec | null = null) {
  const chunks = await collect(
    encryptFile(bytesSource(data), {
      key,
      fileId: FILE_A,
      chunkSize,
      codec,
      unsafeAllowSmallChunks: true,
    }),
  );
  const compression = codec ? codec.alg : 'none';
  const plain = await collect(
    decryptFile(async (i) => chunks[i]!.bytes, {
      key,
      fileId: FILE_A,
      total: chunks.length,
      compression,
      codecs: [gzipCodec],
    }),
  );
  return { chunks, plain: concat(...plain) };
}

describe('chunk math', () => {
  it('counts chunks, with one chunk for an empty file', () => {
    expect(chunkCount(0, 8)).toBe(1);
    expect(chunkCount(8, 8)).toBe(1);
    expect(chunkCount(9, 8)).toBe(2);
    expect(chunkIndexForOffset(0, 8)).toBe(0);
    expect(chunkIndexForOffset(15, 8)).toBe(1);
    expect(chunkIndexForOffset(16, 8)).toBe(2);
  });
  it('validates chunk size bounds', () => {
    expect(() => validateChunkSize(CHUNK_SIZE.default)).not.toThrow();
    expect(() => validateChunkSize(CHUNK_SIZE.min - 1)).toThrow(InvalidArgumentError);
    expect(() => validateChunkSize(CHUNK_SIZE.max + 1)).toThrow(InvalidArgumentError);
    expect(() => validateChunkSize(CHUNK_SIZE.min + 0.5)).toThrow(InvalidArgumentError);
  });
});

describe('encryptFile / decryptFile', () => {
  it('round-trips arbitrary data at arbitrary chunk sizes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ maxLength: 300 }),
        fc.integer({ min: 1, max: 64 }),
        async (d, cs) => {
          const data = new Uint8Array(d);
          const { chunks, plain } = await roundTrip(data, cs);
          expect(chunks.length).toBe(chunkCount(data.length, cs));
          expect(equal(plain, data)).toBe(true);
          expect(chunks.at(-1) && parseHeader(chunks.at(-1)!.bytes).final).toBe(true);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('encrypts single chunks independently and rejects bad indexes', async () => {
    const data = utf8('abcdefghij');
    const o = { key, fileId: FILE_A, chunkSize: 4, unsafeAllowSmallChunks: true };
    const c2 = await encryptChunkAt(bytesSource(data), 2, o);
    expect(c2).toMatchObject({ index: 2, total: 3, plainSize: 2 });
    const back = await decryptChunk(c2.bytes, 2, {
      key,
      fileId: FILE_A,
      total: 3,
      compression: 'none',
    });
    expect(new TextDecoder().decode(back)).toBe('ij');
    await expect(encryptChunkAt(bytesSource(data), 3, o)).rejects.toThrow(InvalidArgumentError);
  });

  it('uses the default 8 MiB chunk size and real Blob sources', async () => {
    const data = secureRandom(CHUNK_SIZE.default + 10);
    const chunks = await collect(
      encryptFile(blobSource(new Blob([data])), { key, fileId: FILE_A }),
    );
    expect(chunks.map((c) => c.plainSize)).toEqual([CHUNK_SIZE.default, 10]);
    expect(chunks.every((c) => c.encSize === c.plainSize + 48)).toBe(true);
    await expect(
      collect(encryptFile(bytesSource(data), { key, fileId: FILE_A, chunkSize: 1024 })),
    ).rejects.toThrow(InvalidArgumentError);
    await expect(
      collect(
        encryptFile(bytesSource(data), {
          key,
          fileId: FILE_A,
          chunkSize: 0,
          unsafeAllowSmallChunks: true,
        }),
      ),
    ).rejects.toThrow(InvalidArgumentError);
  });

  it('compresses compressible chunks and stores incompressible ones as-is (< 5% rule)', async () => {
    const text = utf8('a,b,c,1,2,3\n'.repeat(500));
    const random = seededRng(8)(4000);
    const data = concat(text, random);
    const { chunks, plain } = await roundTrip(data, 6000, gzipCodec);
    expect(chunks.map((c) => c.compressed)).toEqual([true, false]);
    expect(chunks[0]!.encSize).toBeLessThan(chunks[0]!.plainSize / 4);
    expect(equal(plain, data)).toBe(true);
  });

  it('fails cleanly on tampering, swaps, reorders, truncation and missing codecs', async () => {
    const data = utf8('0123456789abcdefghij'.repeat(100));
    const { chunks } = await roundTrip(data, 800, gzipCodec);
    const o = {
      key,
      fileId: FILE_A,
      total: chunks.length,
      compression: 'gzip' as const,
      codecs: [gzipCodec],
    };
    // reorder
    await expect(decryptChunk(chunks[1]!.bytes, 0, o)).rejects.toThrow(IntegrityError);
    // swap between files
    await expect(decryptChunk(chunks[0]!.bytes, 0, { ...o, fileId: FILE_B })).rejects.toThrow(
      IntegrityError,
    );
    // drop the final chunk: manifest says total-1
    await expect(
      collect(decryptFile(async (i) => chunks[i]!.bytes, { ...o, total: chunks.length - 1 })),
    ).rejects.toThrow(IntegrityError);
    await expect(
      collect(decryptFile(async (i) => chunks[i]!.bytes, { ...o, total: 0 })),
    ).rejects.toThrow(IntegrityError);
    // compressed chunk but the file claims no compression, or the codec is unavailable
    const compressedIdx = chunks.findIndex((c) => c.compressed);
    expect(compressedIdx).toBeGreaterThanOrEqual(0);
    await expect(
      decryptChunk(chunks[compressedIdx]!.bytes, compressedIdx, { ...o, compression: 'none' }),
    ).rejects.toThrow(IntegrityError);
    await expect(
      decryptChunk(chunks[compressedIdx]!.bytes, compressedIdx, { ...o, compression: 'zstd' }),
    ).rejects.toThrow(UnsupportedError);
  });
});
