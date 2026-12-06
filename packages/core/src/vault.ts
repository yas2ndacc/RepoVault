/**
 * vault.json (SPEC §5.2, FORMAT.md §3): key hierarchy, wrap/unwrap, unlock, re-key.
 *
 *   passphrase ─Argon2id─► KEK_pass ─┐
 *   recovery key ─HKDF───► KEK_rec ──┤ AES-256-GCM wrap
 *                                    ▼
 *                    DEK (32 random bytes) → imported as a non-extractable HKDF key
 */
import {
  type Bytes,
  type Rng,
  concat,
  fromBase32,
  fromBase64,
  secureRandom,
  toBase32,
  toBase64,
  utf8,
} from './bytes';
import {
  KDF_SALT_LEN,
  KEY_LEN,
  LABELS,
  NONCE_LEN,
  type KdfParams,
  aesGcmDecrypt,
  aesGcmEncrypt,
  calibrateKdf,
  deriveAesKey,
  deriveKekFromPassphrase,
  deriveKekFromRecoveryKey,
  importHkdfKey,
  validateKdfParams,
} from './crypto';
import { FormatError, IntegrityError, UnsupportedError, WrongKeyError } from './errors';
import { FORMAT_NAME, FORMAT_VERSION } from './constants';

export type WrappedKeyId = 'passphrase' | 'recovery';

export type WrappedKeyJson = { id: WrappedKeyId; alg: 'A256GCM'; nonce: string; ct: string };

export type VaultJson = {
  format: typeof FORMAT_NAME;
  version: typeof FORMAT_VERSION;
  createdAt: string;
  kdf: { alg: 'argon2id'; m: number; t: number; p: number; salt: string };
  wrappedKeys: WrappedKeyJson[];
  keyCheck: string;
};

/** What unlocking returns. `dek` is non-extractable; derive subkeys with keys.ts. */
export type UnlockedVault = { dek: CryptoKey };

export type Secret = { kind: 'passphrase'; value: string } | { kind: 'recovery'; value: string };

const KEY_CHECK_PLAINTEXT = 'RepoVault key check v1';

function wrapAad(id: WrappedKeyId): Bytes {
  return utf8(`rv/wrap/v1:${id}`);
}

// ---------------------------------------------------------------------------------------------
// Recovery key: 32 random bytes → base32 (52 chars) in 13 groups of 4, e.g. "ABCD-EFGH-…".
// ---------------------------------------------------------------------------------------------

export function formatRecoveryKey(bytes: Uint8Array): string {
  if (bytes.length !== KEY_LEN) throw new FormatError('recovery key must be 32 bytes');
  return (toBase32(bytes).match(/.{1,4}/g) ?? []).join('-');
}

/** Accepts any case, spaces and dashes. Maps the look-alikes 0→O, 1→I, 8→B (not in the alphabet). */
export function parseRecoveryKey(text: string): Bytes {
  const cleaned = text
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/0/g, 'O')
    .replace(/1/g, 'I')
    .replace(/8/g, 'B');
  if (cleaned.length !== 52) throw new FormatError('recovery key must be 52 characters');
  return fromBase32(cleaned);
}

// ---------------------------------------------------------------------------------------------

async function wrap(
  kek: CryptoKey,
  id: WrappedKeyId,
  dek: Uint8Array,
  rng: Rng,
): Promise<WrappedKeyJson> {
  const nonce = rng(NONCE_LEN);
  const ct = await aesGcmEncrypt(kek, nonce, dek, wrapAad(id));
  return { id, alg: 'A256GCM', nonce: toBase64(nonce), ct: toBase64(ct) };
}

async function makeKeyCheck(dek: CryptoKey, rng: Rng): Promise<string> {
  const key = await deriveAesKey(dek, LABELS.check);
  const nonce = rng(NONCE_LEN);
  const ct = await aesGcmEncrypt(key, nonce, utf8(KEY_CHECK_PLAINTEXT), utf8(LABELS.check));
  return toBase64(concat(nonce, ct));
}

async function verifyKeyCheck(dek: CryptoKey, keyCheck: string): Promise<void> {
  const bytes = fromBase64(keyCheck);
  const key = await deriveAesKey(dek, LABELS.check);
  const pt = await aesGcmDecrypt(
    key,
    bytes.subarray(0, NONCE_LEN),
    bytes.subarray(NONCE_LEN),
    utf8(LABELS.check),
  );
  if (new TextDecoder().decode(pt) !== KEY_CHECK_PLAINTEXT)
    throw new IntegrityError('key check mismatch');
}

function kdfFromJson(v: VaultJson): KdfParams {
  return { ...v.kdf, salt: fromBase64(v.kdf.salt) };
}

function kdfToJson(k: KdfParams): VaultJson['kdf'] {
  return { alg: k.alg, m: k.m, t: k.t, p: k.p, salt: toBase64(k.salt) };
}

export type CreateVaultOptions = {
  passphrase: string;
  /** Defaults to calibrateKdf() on this device. */
  kdf?: KdfParams;
  now?: () => Date;
  rng?: Rng;
};

export type CreatedVault = { vault: VaultJson; recoveryKey: string; unlocked: UnlockedVault };

export async function createVault(opts: CreateVaultOptions): Promise<CreatedVault> {
  const rng = opts.rng ?? secureRandom;
  const kdf = opts.kdf ?? (await calibrateKdf({ rng }));
  validateKdfParams(kdf);
  const dekRaw = rng(KEY_LEN);
  const recoveryRaw = rng(KEY_LEN);
  try {
    const kekPass = await deriveKekFromPassphrase(opts.passphrase, kdf);
    const kekRec = await deriveKekFromRecoveryKey(recoveryRaw);
    const dek = await importHkdfKey(dekRaw);
    const vault: VaultJson = {
      format: FORMAT_NAME,
      version: FORMAT_VERSION,
      createdAt: (opts.now?.() ?? new Date()).toISOString(),
      kdf: kdfToJson(kdf),
      wrappedKeys: [
        await wrap(kekPass, 'passphrase', dekRaw, rng),
        await wrap(kekRec, 'recovery', dekRaw, rng),
      ],
      keyCheck: await makeKeyCheck(dek, rng),
    };
    return { vault, recoveryKey: formatRecoveryKey(recoveryRaw), unlocked: { dek } };
  } finally {
    dekRaw.fill(0);
    recoveryRaw.fill(0);
  }
}

/** Validate untrusted JSON (downloaded from GitHub) into a VaultJson. */
export function parseVaultJson(input: unknown): VaultJson {
  const v = (typeof input === 'string' ? safeJson(input) : input) as Partial<VaultJson> | null;
  if (!v || typeof v !== 'object' || v.format !== FORMAT_NAME)
    throw new FormatError('not a RepoVault vault.json');
  if (v.version !== FORMAT_VERSION)
    throw new UnsupportedError(`unsupported vault version ${String(v.version)}`);
  const k = v.kdf;
  if (!k || k.alg !== 'argon2id' || typeof k.salt !== 'string')
    throw new UnsupportedError('unsupported KDF');
  const salt = fromBase64(k.salt);
  if (salt.length < KDF_SALT_LEN) throw new FormatError('KDF salt too short');
  validateKdfParams({ alg: k.alg, m: k.m, t: k.t, p: k.p, salt });
  if (
    typeof v.createdAt !== 'string' ||
    typeof v.keyCheck !== 'string' ||
    !Array.isArray(v.wrappedKeys)
  ) {
    throw new FormatError('vault.json is missing fields');
  }
  for (const w of v.wrappedKeys) {
    if (!w || (w.id !== 'passphrase' && w.id !== 'recovery') || w.alg !== 'A256GCM') {
      throw new FormatError('bad wrapped key entry');
    }
    if (fromBase64(w.nonce).length !== NONCE_LEN || typeof w.ct !== 'string')
      throw new FormatError('bad wrapped key');
  }
  return v as VaultJson;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new FormatError('vault.json is not JSON');
  }
}

async function kekFor(vault: VaultJson, secret: Secret): Promise<CryptoKey> {
  return secret.kind === 'passphrase'
    ? deriveKekFromPassphrase(secret.value, kdfFromJson(vault))
    : deriveKekFromRecoveryKey(parseRecoveryKey(secret.value));
}

/** Returns the raw DEK. Callers must zero it. Wrong secret → WrongKeyError. */
async function unwrapRaw(vault: VaultJson, secret: Secret): Promise<Bytes> {
  const entry = vault.wrappedKeys.find((w) => w.id === secret.kind);
  if (!entry) throw new WrongKeyError(`this vault has no ${secret.kind} key`);
  let kek: CryptoKey;
  try {
    kek = await kekFor(vault, secret);
  } catch (e) {
    if (e instanceof FormatError) throw new WrongKeyError('recovery key is not valid');
    throw e;
  }
  try {
    const raw = await aesGcmDecrypt(
      kek,
      fromBase64(entry.nonce),
      fromBase64(entry.ct),
      wrapAad(entry.id),
    );
    if (raw.length !== KEY_LEN) throw new IntegrityError('wrapped key has wrong length');
    return raw;
  } catch (e) {
    if (e instanceof IntegrityError) throw new WrongKeyError();
    throw e;
  }
}

/**
 * Unlock with a passphrase or the recovery key.
 * - wrong secret → WrongKeyError (expected; show "wrong passphrase")
 * - right secret but keyCheck fails → IntegrityError (vault.json was tampered with)
 */
export async function unlockVault(vault: VaultJson, secret: Secret): Promise<UnlockedVault> {
  const raw = await unwrapRaw(vault, secret);
  try {
    const dek = await importHkdfKey(raw);
    await verifyKeyCheck(dek, vault.keyCheck);
    return { dek };
  } finally {
    raw.fill(0);
  }
}

/** Re-wrap the DEK under a new passphrase (new salt). O(1): no file is re-encrypted. */
export async function changePassphrase(
  vault: VaultJson,
  current: Secret,
  newPassphrase: string,
  opts: { kdf?: KdfParams; rng?: Rng } = {},
): Promise<VaultJson> {
  const rng = opts.rng ?? secureRandom;
  const raw = await unwrapRaw(vault, current);
  try {
    const kdf = opts.kdf ?? (await calibrateKdf({ rng }));
    validateKdfParams(kdf);
    const kek = await deriveKekFromPassphrase(newPassphrase, kdf);
    const wrapped = await wrap(kek, 'passphrase', raw, rng);
    return {
      ...vault,
      kdf: kdfToJson(kdf),
      wrappedKeys: [wrapped, ...vault.wrappedKeys.filter((w) => w.id !== 'passphrase')],
    };
  } finally {
    raw.fill(0);
  }
}

/** Replace the recovery key. The old one stops working. */
export async function regenerateRecoveryKey(
  vault: VaultJson,
  current: Secret,
  opts: { rng?: Rng } = {},
): Promise<{ vault: VaultJson; recoveryKey: string }> {
  const rng = opts.rng ?? secureRandom;
  const raw = await unwrapRaw(vault, current);
  const recoveryRaw = rng(KEY_LEN);
  try {
    const kek = await deriveKekFromRecoveryKey(recoveryRaw);
    const wrapped = await wrap(kek, 'recovery', raw, rng);
    return {
      vault: {
        ...vault,
        wrappedKeys: [...vault.wrappedKeys.filter((w) => w.id !== 'recovery'), wrapped],
      },
      recoveryKey: formatRecoveryKey(recoveryRaw),
    };
  } finally {
    raw.fill(0);
    recoveryRaw.fill(0);
  }
}
