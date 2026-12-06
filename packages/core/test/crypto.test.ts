import { describe, expect, it } from 'vitest';
import {
  IntegrityError,
  InvalidArgumentError,
  KDF_MIN,
  aesGcmDecrypt,
  aesGcmEncrypt,
  argon2idRaw,
  calibrateKdf,
  deriveAesKey,
  importAesKey,
  importHkdfKey,
  newNonce,
  normalizePassphrase,
  toHex,
  utf8,
  validateKdfParams,
} from '../src/index';
import { minKdf, seededRng } from './helpers';

describe('AES-GCM', () => {
  it('round-trips and authenticates AAD', async () => {
    const key = await importAesKey(new Uint8Array(32).fill(1));
    const nonce = newNonce();
    const ct = await aesGcmEncrypt(key, nonce, utf8('hello'), utf8('aad'));
    expect(ct.length).toBe(5 + 16);
    expect(new TextDecoder().decode(await aesGcmDecrypt(key, nonce, ct, utf8('aad')))).toBe(
      'hello',
    );
    await expect(aesGcmDecrypt(key, nonce, ct, utf8('other'))).rejects.toThrow(IntegrityError);
    await expect(aesGcmDecrypt(key, nonce, ct.subarray(0, 10), utf8('aad'))).rejects.toThrow(
      IntegrityError,
    );
    await expect(aesGcmDecrypt(key, new Uint8Array(8), ct, utf8('aad'))).rejects.toThrow(
      IntegrityError,
    );
    await expect(aesGcmEncrypt(key, new Uint8Array(8), ct, utf8('aad'))).rejects.toThrow(
      InvalidArgumentError,
    );
  });

  it('rejects wrong key sizes and keeps keys non-extractable', async () => {
    await expect(importAesKey(new Uint8Array(16))).rejects.toThrow(InvalidArgumentError);
    await expect(importHkdfKey(new Uint8Array(31))).rejects.toThrow(InvalidArgumentError);
    const k = await deriveAesKey(await importHkdfKey(new Uint8Array(32)), 'rv/test');
    expect(k.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', k)).rejects.toThrow();
  });

  it('HKDF with empty salt equals the RFC 5869 all-zero salt', async () => {
    const base = await importHkdfKey(new Uint8Array(32).fill(9));
    const bits = (salt: Uint8Array<ArrayBuffer>) =>
      crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8('x') }, base, 256);
    expect(toHex(new Uint8Array(await bits(new Uint8Array(0))))).toBe(
      toHex(new Uint8Array(await bits(new Uint8Array(32)))),
    );
  });
});

describe('Argon2id', () => {
  it('matches a known-answer vector at the SPEC minimum', async () => {
    const raw = await argon2idRaw('password', {
      alg: 'argon2id',
      ...KDF_MIN,
      salt: utf8('somesaltsomesalt'),
    });
    // Cross-checked with Python argon2-cffi hash_secret_raw (see docs/FORMAT.md §2).
    expect(toHex(raw)).toBe('7664ad4ba1a3c999fcdd0991ffc2270f78302d2383233db5e7befc85d1bb1819');
  });

  it('normalizes passphrases to NFC', () => {
    expect(normalizePassphrase('é')).toBe('é');
  });

  it('enforces the parameter floor and ceiling', () => {
    const ok = minKdf();
    expect(() => validateKdfParams(ok)).not.toThrow();
    expect(() => validateKdfParams({ ...ok, m: 1024 })).toThrow(InvalidArgumentError);
    expect(() => validateKdfParams({ ...ok, t: 2 })).toThrow(InvalidArgumentError);
    expect(() => validateKdfParams({ ...ok, p: 0 })).toThrow(InvalidArgumentError);
    expect(() => validateKdfParams({ ...ok, m: 4_194_304 })).toThrow(InvalidArgumentError);
    expect(() => validateKdfParams({ ...ok, t: 1.5 })).toThrow(InvalidArgumentError);
    expect(() => validateKdfParams({ ...ok, salt: new Uint8Array(8) })).toThrow(
      InvalidArgumentError,
    );
  });
});

describe('calibrateKdf', () => {
  const rng = seededRng(1);
  it('scales iterations toward the target time', async () => {
    expect((await calibrateKdf({ rng, targetMs: 1000, measure: async () => 250 })).t).toBe(12);
    expect((await calibrateKdf({ rng, targetMs: 1000, measure: async () => 500 })).t).toBe(6);
    expect((await calibrateKdf({ rng, targetMs: 1000, measure: async () => 5000 })).t).toBe(3);
    expect((await calibrateKdf({ rng, targetMs: 1000, maxT: 4, measure: async () => 1 })).t).toBe(
      4,
    );
  });
  it('never goes below the floor and uses a fresh 16-byte salt', async () => {
    const p = await calibrateKdf({ targetMs: 1 });
    expect(p.m).toBe(KDF_MIN.m);
    expect(p.t).toBe(KDF_MIN.t);
    expect(p.salt.length).toBe(16);
  });
});
