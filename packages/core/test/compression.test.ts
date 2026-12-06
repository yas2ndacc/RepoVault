import { describe, expect, it } from 'vitest';
import { IntegrityError, compressionPolicy, gzipCodec, utf8, worthCompressing } from '../src/index';
import { seededRng } from './helpers';

describe('gzip codec', () => {
  it('round-trips', async () => {
    const data = utf8('hello '.repeat(1000));
    const c = await gzipCodec.compress(data);
    expect(c.length).toBeLessThan(100);
    expect(new TextDecoder().decode(await gzipCodec.decompress(c, data.length))).toBe(
      'hello '.repeat(1000),
    );
  });
  it('rejects decompression bombs, length mismatches and garbage', async () => {
    const data = utf8('x'.repeat(100_000));
    const c = await gzipCodec.compress(data);
    await expect(gzipCodec.decompress(c, 1000)).rejects.toThrow(IntegrityError);
    await expect(gzipCodec.decompress(c, 200_000)).rejects.toThrow(IntegrityError);
    await expect(gzipCodec.decompress(seededRng(4)(64), 64)).rejects.toThrow(IntegrityError);
  });
});

describe('compression policy (SPEC §6.2)', () => {
  it.each([
    ['image/jpeg', 'a.JPG', 'none'],
    ['video/mp4', 'clip.mp4', 'none'],
    ['application/zip', 'x.zip', 'none'],
    ['application/pdf', 'doc.pdf', 'none'],
    ['text/csv', 'data.csv', 'zstd'],
    ['application/octet-stream', 'photo.dng', 'zstd'],
    ['image/tiff', 'scan', 'zstd'],
    ['image/png', 'noext', 'none'],
    ['audio/wav', 'take', 'zstd'],
    ['application/json; charset=utf-8', 'blob', 'zstd'],
    ['text/plain', 'README', 'zstd'],
    ['application/octet-stream', 'mystery.bin', 'none'],
  ] as const)('%s %s → %s', (mime, name, alg) => {
    expect(compressionPolicy(mime, name)).toBe(alg);
  });
  it('keeps compression only if it saves at least 5%', () => {
    expect(worthCompressing(100, 95)).toBe(true);
    expect(worthCompressing(100, 96)).toBe(false);
    expect(worthCompressing(0, 20)).toBe(false);
  });
});
