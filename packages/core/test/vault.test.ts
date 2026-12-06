import { beforeAll, describe, expect, it } from 'vitest';
import {
  FormatError,
  IntegrityError,
  InvalidArgumentError,
  UnsupportedError,
  type CreatedVault,
  type VaultJson,
  WrongKeyError,
  aesGcmDecrypt,
  aesGcmEncrypt,
  changePassphrase,
  createVault,
  fileKey,
  formatRecoveryKey,
  fromBase64,
  manifestKey,
  newNonce,
  parseRecoveryKey,
  parseVaultJson,
  regenerateRecoveryKey,
  thumbKey,
  toBase64,
  unlockVault,
  utf8,
} from '../src/index';
import { FILE_A, minKdf, seededRng } from './helpers';

const PASS = 'correct horse battery staple';

let created: CreatedVault;
beforeAll(async () => {
  created = await createVault({
    passphrase: PASS,
    kdf: minKdf(),
    now: () => new Date('2026-12-06T00:00:00Z'),
  });
});

/** Proves two unlocked DEKs are the same key, without exporting anything. */
async function sameDek(a: CryptoKey, b: CryptoKey): Promise<boolean> {
  const n = newNonce();
  const ct = await aesGcmEncrypt(await fileKey(a, FILE_A), n, utf8('probe'), new Uint8Array());
  try {
    await aesGcmDecrypt(await fileKey(b, FILE_A), n, ct, new Uint8Array());
    return true;
  } catch {
    return false;
  }
}

describe('createVault', () => {
  it('writes the SPEC §5.2 shape', () => {
    const v = created.vault;
    expect(v.format).toBe('repovault');
    expect(v.version).toBe(1);
    expect(v.createdAt).toBe('2026-12-06T00:00:00.000Z');
    expect(v.kdf).toMatchObject({ alg: 'argon2id', m: 65536, t: 3, p: 1 });
    expect(v.wrappedKeys.map((w) => w.id)).toEqual(['passphrase', 'recovery']);
    expect(v.wrappedKeys.every((w) => w.alg === 'A256GCM')).toBe(true);
    expect(fromBase64(v.keyCheck).length).toBe(12 + 22 + 16);
    expect(JSON.stringify(v)).not.toContain(PASS);
    expect(parseVaultJson(JSON.stringify(v))).toEqual(v);
  });

  it('formats a 52-char recovery key in 13 groups', () => {
    expect(created.recoveryKey).toMatch(/^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/);
    expect(created.unlocked.dek.extractable).toBe(false);
  });

  it('calibrates the KDF when no params are given', async () => {
    const c = await createVault({ passphrase: PASS });
    expect(c.vault.kdf.t).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it('rejects weak KDF params', async () => {
    await expect(createVault({ passphrase: PASS, kdf: { ...minKdf(), t: 1 } })).rejects.toThrow(
      InvalidArgumentError,
    );
  });
});

describe('unlock', () => {
  it('unlocks with the passphrase and the recovery key to the same DEK', async () => {
    const a = await unlockVault(created.vault, { kind: 'passphrase', value: PASS });
    const b = await unlockVault(created.vault, { kind: 'recovery', value: created.recoveryKey });
    expect(await sameDek(a.dek, created.unlocked.dek)).toBe(true);
    expect(await sameDek(b.dek, created.unlocked.dek)).toBe(true);
  });

  it('accepts a sloppily typed recovery key', async () => {
    const sloppy = created.recoveryKey.toLowerCase().replace(/-/g, ' ');
    const u = await unlockVault(created.vault, { kind: 'recovery', value: sloppy });
    expect(await sameDek(u.dek, created.unlocked.dek)).toBe(true);
  });

  it('gives a clean WrongKeyError for a wrong passphrase or recovery key', async () => {
    await expect(unlockVault(created.vault, { kind: 'passphrase', value: 'nope' })).rejects.toThrow(
      WrongKeyError,
    );
    const other = formatRecoveryKey(seededRng(99)(32));
    await expect(unlockVault(created.vault, { kind: 'recovery', value: other })).rejects.toThrow(
      WrongKeyError,
    );
    await expect(
      unlockVault(created.vault, { kind: 'recovery', value: 'too-short' }),
    ).rejects.toThrow(WrongKeyError);
    const noRecovery = { ...created.vault, wrappedKeys: created.vault.wrappedKeys.slice(0, 1) };
    await expect(
      unlockVault(noRecovery, { kind: 'recovery', value: created.recoveryKey }),
    ).rejects.toThrow(WrongKeyError);
  });

  it('treats NFC and NFD forms of a passphrase as the same', async () => {
    const c = await createVault({ passphrase: 'café', kdf: minKdf(3) });
    const u = await unlockVault(c.vault, { kind: 'passphrase', value: 'café' });
    expect(await sameDek(u.dek, c.unlocked.dek)).toBe(true);
  });

  it('detects a tampered keyCheck as an integrity error, not a wrong passphrase', async () => {
    const kc = fromBase64(created.vault.keyCheck);
    kc[20] = (kc[20] ?? 0) ^ 1;
    const tampered: VaultJson = { ...created.vault, keyCheck: toBase64(kc) };
    await expect(unlockVault(tampered, { kind: 'passphrase', value: PASS })).rejects.toThrow(
      IntegrityError,
    );
  });

  it('a wrapped key moved to the other slot does not unwrap (AAD binds the slot id)', async () => {
    const [p, r] = created.vault.wrappedKeys;
    const swapped: VaultJson = {
      ...created.vault,
      wrappedKeys: [
        { ...p!, nonce: r!.nonce, ct: r!.ct },
        { ...r!, nonce: p!.nonce, ct: p!.ct },
      ],
    };
    await expect(
      unlockVault(swapped, { kind: 'recovery', value: created.recoveryKey }),
    ).rejects.toThrow(WrongKeyError);
  });
});

describe('re-keying', () => {
  it('changePassphrase re-wraps only the passphrase slot', async () => {
    const v2 = await changePassphrase(
      created.vault,
      { kind: 'passphrase', value: PASS },
      'new pass',
      {
        kdf: minKdf(11),
      },
    );
    expect(v2.kdf.salt).not.toBe(created.vault.kdf.salt);
    await expect(unlockVault(v2, { kind: 'passphrase', value: PASS })).rejects.toThrow(
      WrongKeyError,
    );
    const a = await unlockVault(v2, { kind: 'passphrase', value: 'new pass' });
    const b = await unlockVault(v2, { kind: 'recovery', value: created.recoveryKey });
    expect(await sameDek(a.dek, created.unlocked.dek)).toBe(true);
    expect(await sameDek(b.dek, created.unlocked.dek)).toBe(true);
  });

  it('changePassphrase works from the recovery key (forgotten passphrase)', async () => {
    const v2 = await changePassphrase(
      created.vault,
      { kind: 'recovery', value: created.recoveryKey },
      'fresh',
      {
        kdf: minKdf(12),
      },
    );
    await unlockVault(v2, { kind: 'passphrase', value: 'fresh' });
  });

  it('regenerateRecoveryKey invalidates the old recovery key', async () => {
    const { vault: v2, recoveryKey } = await regenerateRecoveryKey(created.vault, {
      kind: 'passphrase',
      value: PASS,
    });
    expect(recoveryKey).not.toBe(created.recoveryKey);
    await expect(unlockVault(v2, { kind: 'recovery', value: created.recoveryKey })).rejects.toThrow(
      WrongKeyError,
    );
    const u = await unlockVault(v2, { kind: 'recovery', value: recoveryKey });
    expect(await sameDek(u.dek, created.unlocked.dek)).toBe(true);
    await unlockVault(v2, { kind: 'passphrase', value: PASS });
  });
});

describe('subkeys', () => {
  it('derives distinct, deterministic keys per purpose and file', async () => {
    const dek = created.unlocked.dek;
    const n = newNonce();
    const ct = await aesGcmEncrypt(await manifestKey(dek), n, utf8('x'), new Uint8Array());
    await aesGcmDecrypt(await manifestKey(dek), n, ct, new Uint8Array());
    await expect(
      aesGcmDecrypt(await thumbKey(dek, FILE_A), n, ct, new Uint8Array()),
    ).rejects.toThrow(IntegrityError);
    await expect(
      aesGcmDecrypt(await fileKey(dek, FILE_A), n, ct, new Uint8Array()),
    ).rejects.toThrow(IntegrityError);
    await expect(fileKey(dek, 'XYZ')).rejects.toThrow(FormatError);
  });
});

describe('recovery key format', () => {
  it('round-trips and maps look-alike digits', () => {
    const raw = seededRng(5)(32);
    const text = formatRecoveryKey(raw);
    expect(parseRecoveryKey(text)).toEqual(raw);
    expect(() => formatRecoveryKey(new Uint8Array(16))).toThrow(FormatError);
    expect(() => parseRecoveryKey('A'.repeat(51))).toThrow(FormatError);
    const withO = text.replace(/O/g, '0');
    expect(parseRecoveryKey(withO)).toEqual(raw);
  });
});

describe('parseVaultJson', () => {
  const good = () => structuredClone(created.vault) as unknown as Record<string, unknown>;
  it('rejects foreign, future or malformed documents', () => {
    expect(() => parseVaultJson('{not json')).toThrow(FormatError);
    expect(() => parseVaultJson(null)).toThrow(FormatError);
    expect(() => parseVaultJson({ ...good(), format: 'x' })).toThrow(FormatError);
    expect(() => parseVaultJson({ ...good(), version: 2 })).toThrow(UnsupportedError);
    expect(() => parseVaultJson({ ...good(), kdf: { alg: 'scrypt' } })).toThrow(UnsupportedError);
    const k = created.vault.kdf;
    expect(() => parseVaultJson({ ...good(), kdf: { ...k, salt: 'AAAA' } })).toThrow(FormatError);
    expect(() => parseVaultJson({ ...good(), kdf: { ...k, m: 1 << 30 } })).toThrow(
      InvalidArgumentError,
    );
    expect(() => parseVaultJson({ ...good(), keyCheck: 1 })).toThrow(FormatError);
    expect(() => parseVaultJson({ ...good(), wrappedKeys: [{ id: 'x', alg: 'A256GCM' }] })).toThrow(
      FormatError,
    );
    const w = created.vault.wrappedKeys[0]!;
    expect(() => parseVaultJson({ ...good(), wrappedKeys: [{ ...w, nonce: 'AAAA' }] })).toThrow(
      FormatError,
    );
  });
});
