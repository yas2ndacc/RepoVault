/**
 * WebCrypto wrappers. No custom primitives: AES-256-GCM, HKDF-SHA256, Argon2id (hash-wasm).
 * See docs/FORMAT.md §2 for the exact labels.
 */
import { argon2id } from 'hash-wasm';
import { type Bytes, type Rng, copy, secureRandom, utf8 } from './bytes';
import { InvalidArgumentError, IntegrityError } from './errors';

export const NONCE_LEN = 12;
export const TAG_LEN = 16;
export const KEY_LEN = 32;

/** HKDF `info` labels (ASCII). Changing any of these is a format change. */
export const LABELS = {
  recovery: 'rv/recovery/v1',
  check: 'rv/check/v1',
  manifest: 'rv/manifest/v1',
  file: 'rv/file/v1',
  thumb: 'rv/thumb/v1',
} as const;

const AES: AesKeyGenParams = { name: 'AES-GCM', length: 256 };

/** Import 32 raw bytes as a non-extractable AES-256-GCM key. */
export async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== KEY_LEN) throw new InvalidArgumentError('AES key must be 32 bytes');
  return crypto.subtle.importKey('raw', copy(raw), AES, false, ['encrypt', 'decrypt']);
}

/** Import 32 raw bytes as a non-extractable HKDF base key (the unlocked DEK). */
export async function importHkdfKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== KEY_LEN) throw new InvalidArgumentError('HKDF key must be 32 bytes');
  return crypto.subtle.importKey('raw', copy(raw), 'HKDF', false, ['deriveKey', 'deriveBits']);
}

/**
 * HKDF-SHA256 → non-extractable AES-256-GCM key. An empty salt is RFC 5869's "HashLen zero bytes",
 * which is what Python's `HKDF(salt=None)` uses too.
 */
export async function deriveAesKey(
  base: CryptoKey,
  info: string,
  salt: Uint8Array = new Uint8Array(0),
): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: copy(salt), info: utf8(info) },
    base,
    AES,
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function aesGcmEncrypt(
  key: CryptoKey,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<Bytes> {
  if (nonce.length !== NONCE_LEN) throw new InvalidArgumentError('nonce must be 12 bytes');
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: copy(nonce), additionalData: copy(aad), tagLength: TAG_LEN * 8 },
    key,
    copy(plaintext),
  );
  return new Uint8Array(ct);
}

/** Throws IntegrityError on any authentication failure (wrong key, tampered bytes or AAD). */
export async function aesGcmDecrypt(
  key: CryptoKey,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Promise<Bytes> {
  if (nonce.length !== NONCE_LEN || ciphertext.length < TAG_LEN) {
    throw new IntegrityError('ciphertext too short');
  }
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: copy(nonce), additionalData: copy(aad), tagLength: TAG_LEN * 8 },
      key,
      copy(ciphertext),
    );
    return new Uint8Array(pt);
  } catch {
    throw new IntegrityError('authentication failed');
  }
}

export function newNonce(rng: Rng = secureRandom): Bytes {
  return rng(NONCE_LEN);
}

// ---------------------------------------------------------------------------------------------
// Argon2id
// ---------------------------------------------------------------------------------------------

export type KdfParams = {
  alg: 'argon2id';
  /** Memory in KiB. */
  m: number;
  t: number;
  p: number;
  salt: Bytes;
};

/** SPEC §5.1 floor: never below m = 64 MiB, t = 3. */
export const KDF_MIN = { m: 65536, t: 3, p: 1 } as const;
/** Upper bounds accepted when *reading* a vault (guards against a hostile vault.json DoS). */
export const KDF_MAX = { m: 1048576, t: 64, p: 4 } as const;
export const KDF_SALT_LEN = 16;

export function validateKdfParams(k: Omit<KdfParams, 'salt'> & { salt: Uint8Array }): void {
  const ok =
    k.alg === 'argon2id' &&
    Number.isInteger(k.m) &&
    Number.isInteger(k.t) &&
    Number.isInteger(k.p) &&
    k.m >= KDF_MIN.m &&
    k.m <= KDF_MAX.m &&
    k.t >= KDF_MIN.t &&
    k.t <= KDF_MAX.t &&
    k.p >= 1 &&
    k.p <= KDF_MAX.p &&
    k.salt.length >= KDF_SALT_LEN;
  if (!ok) throw new InvalidArgumentError('KDF parameters out of range');
}

/** Unicode-normalize so the same passphrase typed on different OSes derives the same key. */
export function normalizePassphrase(passphrase: string): string {
  return passphrase.normalize('NFC');
}

export async function argon2idRaw(passphrase: string, k: KdfParams): Promise<Bytes> {
  validateKdfParams(k);
  const out = await argon2id({
    password: utf8(normalizePassphrase(passphrase)),
    salt: k.salt,
    iterations: k.t,
    memorySize: k.m,
    parallelism: k.p,
    hashLength: KEY_LEN,
    outputType: 'binary',
  });
  return copy(out);
}

/** KEK_pass = Argon2id(passphrase) as a non-extractable AES key. */
export async function deriveKekFromPassphrase(
  passphrase: string,
  k: KdfParams,
): Promise<CryptoKey> {
  const raw = await argon2idRaw(passphrase, k);
  try {
    return await importAesKey(raw);
  } finally {
    raw.fill(0);
  }
}

/** KEK_rec = HKDF-SHA256(recovery key, salt = empty, info = "rv/recovery/v1"). */
export async function deriveKekFromRecoveryKey(recoveryKey: Uint8Array): Promise<CryptoKey> {
  const base = await importHkdfKey(recoveryKey);
  return deriveAesKey(base, LABELS.recovery);
}

export type CalibrateOptions = {
  /** Target unlock time; SPEC says ≈ 0.5–1.5 s. Default 1000 ms. */
  targetMs?: number;
  maxT?: number;
  rng?: Rng;
  /** Injected for tests. Defaults to running Argon2id once at KDF_MIN and timing it. */
  measure?: (params: KdfParams) => Promise<number>;
};

/**
 * Pick Argon2id parameters for this device. Memory stays at the 64 MiB floor (safe on phones);
 * iterations scale up from 3 until one derivation takes about `targetMs`.
 */
export async function calibrateKdf(opts: CalibrateOptions = {}): Promise<KdfParams> {
  const targetMs = opts.targetMs ?? 1000;
  const maxT = Math.min(opts.maxT ?? 12, KDF_MAX.t);
  const salt = (opts.rng ?? secureRandom)(KDF_SALT_LEN);
  const base: KdfParams = { alg: 'argon2id', ...KDF_MIN, salt };
  const measure =
    opts.measure ??
    (async (params: KdfParams) => {
      const start = performance.now();
      await argon2idRaw('calibration', params);
      return performance.now() - start;
    });
  const elapsed = Math.max(await measure(base), 1);
  const t = Math.min(maxT, Math.max(KDF_MIN.t, Math.round((KDF_MIN.t * targetMs) / elapsed)));
  return { ...base, t };
}
