import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  FormatError,
  concat,
  copy,
  equal,
  fromBase32,
  fromBase64,
  fromHex,
  fromUtf8,
  secureRandom,
  toBase32,
  toBase64,
  toHex,
  utf8,
} from '../src/index';
import { bytesOf } from './helpers';

const arbBytes = fc.uint8Array({ maxLength: 200 }).map((b) => new Uint8Array(b));

describe('encodings', () => {
  it('hex round-trips', () => {
    fc.assert(fc.property(arbBytes, (b) => equal(fromHex(toHex(b)), b)));
  });
  it('base64 round-trips (including > 32 KiB inputs)', () => {
    fc.assert(fc.property(arbBytes, (b) => equal(fromBase64(toBase64(b)), b)));
    const big = secureRandom(12 * 1024 * 1024); // multi-MB: must not overflow the regex engine
    expect(equal(fromBase64(toBase64(big)), big)).toBe(true);
  });
  it('base32 round-trips and matches RFC 4648 vectors', () => {
    fc.assert(fc.property(arbBytes, (b) => equal(fromBase32(toBase32(b)), b)));
    expect(toBase32(utf8('foobar'))).toBe('MZXW6YTBOI');
    expect(toBase32(utf8('f'))).toBe('MY');
  });
  it('rejects malformed input', () => {
    expect(() => fromHex('abc')).toThrow(FormatError);
    expect(() => fromHex('zz')).toThrow(FormatError);
    expect(() => fromBase64('a$==')).toThrow(FormatError);
    expect(() => fromBase64('abc')).toThrow(FormatError);
    expect(() => fromBase32('M1')).toThrow(FormatError);
    expect(() => fromBase32('MZ')).toThrow(FormatError); // non-zero trailing bits
    expect(() => fromBase32('MYA')).toThrow(FormatError); // dangling 5+ bits
    expect(() => fromUtf8(bytesOf(0xff, 0xfe))).toThrow(FormatError);
  });
});

describe('helpers', () => {
  it('concat / copy / equal', () => {
    expect([...concat(bytesOf(1), bytesOf(), bytesOf(2, 3))]).toEqual([1, 2, 3]);
    const src = bytesOf(1, 2, 3, 4).subarray(1, 3);
    const c = copy(src);
    expect(c.byteOffset).toBe(0);
    expect([...c]).toEqual([2, 3]);
    expect(equal(bytesOf(1, 2), bytesOf(1, 2))).toBe(true);
    expect(equal(bytesOf(1, 2), bytesOf(1, 3))).toBe(false);
    expect(equal(bytesOf(1), bytesOf(1, 2))).toBe(false);
    expect(fromUtf8(utf8('héllo ✓'))).toBe('héllo ✓');
  });
});
