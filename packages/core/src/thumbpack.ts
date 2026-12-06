/**
 * Thumbnail packs (SPEC §5.4, FORMAT.md §5): a concatenation of `[nonce 12][ciphertext+tag]`
 * records. Record key = K_thumb(fileId), AAD = fileId bytes || "thumb" | "preview".
 */
import { type Bytes, type Rng, concat, secureRandom, utf8 } from './bytes';
import { NONCE_LEN, TAG_LEN, aesGcmDecrypt, aesGcmEncrypt } from './crypto';
import { IntegrityError } from './errors';
import { fileIdBytes } from './keys';

export type ThumbKind = 'thumb' | 'preview';

export type PackInput = { fileId: string; kind: ThumbKind; key: CryptoKey; data: Uint8Array };
export type PackEntry = { fileId: string; kind: ThumbKind; offset: number; length: number };

function aad(fileId: string, kind: ThumbKind): Bytes {
  return concat(fileIdBytes(fileId), utf8(kind));
}

export async function buildPack(
  items: readonly PackInput[],
  rng: Rng = secureRandom,
): Promise<{ bytes: Bytes; entries: PackEntry[] }> {
  const parts: Uint8Array[] = [];
  const entries: PackEntry[] = [];
  let offset = 0;
  for (const it of items) {
    const nonce = rng(NONCE_LEN);
    const record = concat(
      nonce,
      await aesGcmEncrypt(it.key, nonce, it.data, aad(it.fileId, it.kind)),
    );
    parts.push(record);
    entries.push({ fileId: it.fileId, kind: it.kind, offset, length: record.length });
    offset += record.length;
  }
  return { bytes: concat(...parts), entries };
}

export async function openPackRecord(
  pack: Uint8Array,
  entry: PackEntry,
  key: CryptoKey,
): Promise<Bytes> {
  const { offset, length } = entry;
  if (offset < 0 || length < NONCE_LEN + TAG_LEN || offset + length > pack.length) {
    throw new IntegrityError('pack record out of bounds');
  }
  const rec = pack.subarray(offset, offset + length);
  return aesGcmDecrypt(
    key,
    rec.subarray(0, NONCE_LEN),
    rec.subarray(NONCE_LEN),
    aad(entry.fileId, entry.kind),
  );
}
