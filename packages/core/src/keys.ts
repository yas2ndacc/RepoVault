/**
 * Subkeys derived from the unlocked DEK (SPEC §5.1), random IDs and repo object paths (§5.3).
 */
import { type Bytes, type Rng, fromHex, secureRandom, toHex } from './bytes';
import { LABELS, deriveAesKey } from './crypto';
import { FormatError } from './errors';

export const FILE_ID_LEN = 16;

/** 128-bit random file ID, lower-case hex (32 chars). */
export function newFileId(rng: Rng = secureRandom): string {
  return toHex(rng(FILE_ID_LEN));
}

export function fileIdBytes(fileId: string): Bytes {
  if (!/^[0-9a-f]{32}$/.test(fileId))
    throw new FormatError('fileId must be 32 lower-case hex chars');
  return fromHex(fileId);
}

export async function manifestKey(dek: CryptoKey): Promise<CryptoKey> {
  return deriveAesKey(dek, LABELS.manifest);
}

export async function fileKey(dek: CryptoKey, fileId: string): Promise<CryptoKey> {
  return deriveAesKey(dek, LABELS.file, fileIdBytes(fileId));
}

export async function thumbKey(dek: CryptoKey, fileId: string): Promise<CryptoKey> {
  return deriveAesKey(dek, LABELS.thumb, fileIdBytes(fileId));
}

export type ObjectKind = 'chunk' | 'thumbs';

/** Meaningless random repo path: `c/<2 hex>/<32 hex>` (chunks) or `t/<2 hex>/<32 hex>` (packs). */
export function newObjectPath(kind: ObjectKind, rng: Rng = secureRandom): string {
  const id = toHex(rng(16));
  return `${kind === 'chunk' ? 'c' : 't'}/${id.slice(0, 2)}/${id}`;
}

export function isObjectPath(path: string): boolean {
  const m = /^([ct])\/([0-9a-f]{2})\/([0-9a-f]{32})$/.exec(path);
  return !!m && m[3]?.slice(0, 2) === m[2];
}
