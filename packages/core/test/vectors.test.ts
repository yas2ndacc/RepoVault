import { describe, expect, it } from 'vitest';
import {
  type PackEntry,
  concat,
  decryptFile,
  fileKey,
  fromBase64,
  fromHex,
  manifestKey,
  openManifestObject,
  openPackRecord,
  parseVaultJson,
  thumbKey,
  unlockVault,
} from '../src/index';
import { collect } from './helpers';
import committed from './vectors/v1.json';
import { generateVectors } from './vectors/generate';

describe('committed test vectors (format contract)', () => {
  it('regenerate byte-for-byte: any format change shows up here', async () => {
    expect(JSON.parse(JSON.stringify(await generateVectors()))).toEqual(committed);
  });

  it('decode with both the passphrase and the recovery key', async () => {
    const vault = parseVaultJson(committed.vaultJson);
    for (const secret of [
      { kind: 'passphrase', value: committed.passphrase },
      { kind: 'recovery', value: committed.recoveryKey },
    ] as const) {
      const { dek } = await unlockVault(vault, secret);
      const f = committed.file;
      const plain = await collect(
        decryptFile(async (i) => fromHex(f.chunksHex[i]!), {
          key: await fileKey(dek, f.fileId),
          fileId: f.fileId,
          total: f.chunksHex.length,
          compression: 'none',
        }),
      );
      expect(new TextDecoder().decode(concat(...plain))).toBe(f.plaintextUtf8);
      const m = committed.manifestRoot;
      expect(
        await openManifestObject(await manifestKey(dek), m.path, fromBase64(m.objectB64)),
      ).toEqual(m.json);
      const t = committed.thumbPack;
      const rec = await openPackRecord(
        fromHex(t.packHex),
        t.entries[1] as PackEntry,
        await thumbKey(dek, t.fileId),
      );
      expect(new TextDecoder().decode(rec)).toBe('preview bytes');
    }
  });
});
