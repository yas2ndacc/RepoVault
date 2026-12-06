import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  FormatError,
  HEADER_LEN,
  IntegrityError,
  InvalidArgumentError,
  UnsupportedError,
  decodeRvc1,
  encodeRvc1,
  fileIdBytes,
  importAesKey,
  parseHeader,
  utf8,
} from '../src/index';
import { FILE_A, FILE_B, seededRng } from './helpers';

let key: CryptoKey;
let other: CryptoKey;
const ctxA = fileIdBytes(FILE_A);
const ctxB = fileIdBytes(FILE_B);
beforeAll(async () => {
  key = await importAesKey(seededRng(1)(32));
  other = await importAesKey(seededRng(2)(32));
});

const enc = (payload: string, index: number, total: number, ctx = ctxA) =>
  encodeRvc1(key, ctx, utf8(payload), {
    index,
    total,
    plainLength: utf8(payload).length,
    compressed: false,
  });

describe('RVC1 encode/decode', () => {
  it('round-trips with the documented header layout', async () => {
    const obj = await enc('hello', 1, 3);
    expect(obj.length).toBe(HEADER_LEN + 5 + 16);
    expect(new TextDecoder().decode(obj.subarray(0, 4))).toBe('RVC1');
    expect([...obj.subarray(4, 20)]).toEqual([1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 3, 0, 0, 0, 5]);
    const h = parseHeader(obj);
    expect(h).toMatchObject({
      version: 1,
      compressed: false,
      final: false,
      index: 1,
      total: 3,
      plainLength: 5,
    });
    const { payload } = await decodeRvc1(key, ctxA, obj, { index: 1, total: 3 });
    expect(new TextDecoder().decode(payload)).toBe('hello');
  });

  it('sets the final flag on the last chunk only', async () => {
    expect(parseHeader(await enc('x', 2, 3)).final).toBe(true);
    expect(parseHeader(await enc('x', 0, 1)).final).toBe(true);
    expect(parseHeader(await enc('x', 0, 2)).final).toBe(false);
  });

  it('validates arguments', async () => {
    const p = utf8('abc');
    const bad = (o: Partial<Parameters<typeof encodeRvc1>[3]>) =>
      encodeRvc1(key, ctxA, p, { index: 0, total: 1, plainLength: 3, compressed: false, ...o });
    await expect(bad({ total: 0 })).rejects.toThrow(InvalidArgumentError);
    await expect(bad({ index: 1 })).rejects.toThrow(InvalidArgumentError);
    await expect(bad({ index: -1 })).rejects.toThrow(InvalidArgumentError);
    await expect(bad({ total: 2 ** 32 })).rejects.toThrow(InvalidArgumentError);
    await expect(bad({ plainLength: 4 })).rejects.toThrow(InvalidArgumentError);
    await expect(bad({ plainLength: -1, compressed: true })).rejects.toThrow(InvalidArgumentError);
    await expect(bad({ nonce: new Uint8Array(8) })).rejects.toThrow(InvalidArgumentError);
  });
});

describe('RVC1 tamper resistance (SPEC §12 Phase 1)', () => {
  it('flipping any single bit of any byte fails', async () => {
    const obj = await enc('tamper me please', 0, 2);
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: obj.length - 1 }),
        fc.integer({ min: 0, max: 7 }),
        async (i, bit) => {
          const t = new Uint8Array(obj);
          t[i] = (t[i] ?? 0) ^ (1 << bit);
          await expect(decodeRvc1(key, ctxA, t, { index: 0, total: 2 })).rejects.toThrow();
        },
      ),
      { numRuns: 300 },
    );
    // and exhaustively: every byte position, low bit
    for (let i = 0; i < obj.length; i++) {
      const t = new Uint8Array(obj);
      t[i] = (t[i] ?? 0) ^ 1;
      await expect(decodeRvc1(key, ctxA, t, { index: 0, total: 2 })).rejects.toThrow();
    }
  });

  it('a chunk swapped in from another file fails (AAD binds fileId)', async () => {
    const fromB = await enc('same position', 0, 2, ctxB);
    await expect(decodeRvc1(key, ctxA, fromB, { index: 0, total: 2 })).rejects.toThrow(
      IntegrityError,
    );
  });

  it('reordered chunks fail (index is authenticated and checked)', async () => {
    const c1 = await enc('second', 1, 3);
    await expect(decodeRvc1(key, ctxA, c1, { index: 0, total: 3 })).rejects.toThrow(IntegrityError);
  });

  it('dropping the final chunk fails (total is authenticated and checked)', async () => {
    // Attacker can't rewrite the header (it's AAD), so a truncated file is caught either by the
    // total mismatch or by the missing final flag.
    const c1of3 = await enc('mid', 1, 3);
    await expect(decodeRvc1(key, ctxA, c1of3, { index: 1, total: 2 })).rejects.toThrow(
      IntegrityError,
    );
  });

  it('wrong key fails', async () => {
    await expect(
      decodeRvc1(other, ctxA, await enc('k', 0, 1), { index: 0, total: 1 }),
    ).rejects.toThrow(IntegrityError);
  });

  it('rejects malformed headers before decrypting', async () => {
    const obj = await enc('h', 0, 1);
    const mut = (i: number, v: number) => {
      const t = new Uint8Array(obj);
      t[i] = v;
      return t;
    };
    expect(() => parseHeader(obj.subarray(0, 40))).toThrow(FormatError);
    expect(() => parseHeader(mut(0, 0x58))).toThrow(FormatError);
    expect(() => parseHeader(mut(4, 2))).toThrow(UnsupportedError);
    expect(() => parseHeader(mut(5, 0b110))).toThrow(FormatError);
    expect(() => parseHeader(mut(7, 1))).toThrow(FormatError);
  });

  it('a forged header with inconsistent fields fails authentication', async () => {
    // Even a header that parses fine is bound by AAD; changing `final` breaks the tag.
    const obj = await enc('z', 0, 2);
    const t = new Uint8Array(obj);
    t[5] = 0b10;
    await expect(decodeRvc1(key, ctxA, t, { index: 0, total: 2 })).rejects.toThrow(IntegrityError);
  });
});
