/**
 * RVC1 object codec (SPEC §5.3, FORMAT.md §4).
 *
 * offset size field
 * 0      4    magic "RVC1"
 * 4      1    version = 1
 * 5      1    flags (bit0 compressed, bit1 final chunk; others must be 0)
 * 6      2    reserved = 0
 * 8      4    chunk index (u32 BE)
 * 12     4    total chunks (u32 BE)
 * 16     4    plaintext length of this chunk before compression (u32 BE)
 * 20     12   nonce
 * 32     …    AES-256-GCM ciphertext || 16-byte tag
 * AAD = bytes[0..32) || context   (context = fileId bytes for file chunks, UTF-8 path for manifest)
 */
import { type Bytes, type Rng, concat, copy, equal, secureRandom, utf8 } from './bytes';
import { NONCE_LEN, TAG_LEN, aesGcmDecrypt, aesGcmEncrypt } from './crypto';
import { FormatError, IntegrityError, InvalidArgumentError, UnsupportedError } from './errors';
import { RVC1_MAGIC } from './constants';

export const RVC1_VERSION = 1;
export const HEADER_LEN = 32;
export const FLAG_COMPRESSED = 0b01;
export const FLAG_FINAL = 0b10;
const KNOWN_FLAGS = FLAG_COMPRESSED | FLAG_FINAL;
const MAGIC = utf8(RVC1_MAGIC);
const U32_MAX = 0xffffffff;

export type Rvc1Header = {
  version: number;
  compressed: boolean;
  final: boolean;
  index: number;
  total: number;
  plainLength: number;
  nonce: Bytes;
};

export type EncodeParams = {
  index: number;
  total: number;
  /** Length of this chunk's plaintext *before* compression. */
  plainLength: number;
  compressed: boolean;
  /** Tests only: a fixed nonce for vectors. Never reuse a nonce with the same key. */
  nonce?: Uint8Array;
  rng?: Rng;
};

function isU32(n: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= U32_MAX;
}

export function encodeHeader(h: Omit<Rvc1Header, 'version'>): Bytes {
  const out = new Uint8Array(HEADER_LEN);
  const view = new DataView(out.buffer);
  out.set(MAGIC, 0);
  view.setUint8(4, RVC1_VERSION);
  view.setUint8(5, (h.compressed ? FLAG_COMPRESSED : 0) | (h.final ? FLAG_FINAL : 0));
  view.setUint16(6, 0);
  view.setUint32(8, h.index);
  view.setUint32(12, h.total);
  view.setUint32(16, h.plainLength);
  out.set(h.nonce, 20);
  return out;
}

export function parseHeader(bytes: Uint8Array): Rvc1Header {
  if (bytes.length < HEADER_LEN + TAG_LEN) throw new FormatError('object too short');
  if (!equal(bytes.subarray(0, 4), MAGIC)) throw new FormatError('bad magic');
  const view = new DataView(bytes.buffer, bytes.byteOffset, HEADER_LEN);
  const version = view.getUint8(4);
  if (version !== RVC1_VERSION) throw new UnsupportedError(`unsupported RVC1 version ${version}`);
  const flags = view.getUint8(5);
  if ((flags & ~KNOWN_FLAGS) !== 0 || view.getUint16(6) !== 0)
    throw new FormatError('reserved bits set');
  return {
    version,
    compressed: (flags & FLAG_COMPRESSED) !== 0,
    final: (flags & FLAG_FINAL) !== 0,
    index: view.getUint32(8),
    total: view.getUint32(12),
    plainLength: view.getUint32(16),
    nonce: copy(bytes.subarray(20, 20 + NONCE_LEN)),
  };
}

/** Encrypt one chunk. `payload` is the (possibly compressed) plaintext. */
export async function encodeRvc1(
  key: CryptoKey,
  context: Uint8Array,
  payload: Uint8Array,
  p: EncodeParams,
): Promise<Bytes> {
  if (!isU32(p.index) || !isU32(p.total) || p.total < 1 || p.index >= p.total) {
    throw new InvalidArgumentError('chunk index/total out of range');
  }
  if (!isU32(p.plainLength)) throw new InvalidArgumentError('plainLength out of range');
  if (!p.compressed && payload.length !== p.plainLength) {
    throw new InvalidArgumentError('uncompressed payload length must equal plainLength');
  }
  const nonce = p.nonce ? copy(p.nonce) : (p.rng ?? secureRandom)(NONCE_LEN);
  if (nonce.length !== NONCE_LEN) throw new InvalidArgumentError('nonce must be 12 bytes');
  const header = encodeHeader({
    compressed: p.compressed,
    final: p.index === p.total - 1,
    index: p.index,
    total: p.total,
    plainLength: p.plainLength,
    nonce,
  });
  const ct = await aesGcmEncrypt(key, nonce, payload, concat(header, context));
  return concat(header, ct);
}

export type Expected = { index: number; total: number };

export type DecodedRvc1 = { header: Rvc1Header; payload: Bytes };

/**
 * Authenticate and decrypt one chunk, then check that its bound position matches what the caller
 * expected. Any mismatch (swap between files, reorder, truncation) throws IntegrityError.
 */
export async function decodeRvc1(
  key: CryptoKey,
  context: Uint8Array,
  bytes: Uint8Array,
  expected: Expected,
): Promise<DecodedRvc1> {
  const header = parseHeader(bytes);
  const payload = await aesGcmDecrypt(
    key,
    header.nonce,
    bytes.subarray(HEADER_LEN),
    concat(bytes.subarray(0, HEADER_LEN), context),
  );
  if (header.index !== expected.index) throw new IntegrityError('chunk index mismatch');
  if (header.total !== expected.total) throw new IntegrityError('chunk total mismatch');
  if (header.final !== (header.index === header.total - 1))
    throw new IntegrityError('final flag mismatch');
  if (!header.compressed && payload.length !== header.plainLength) {
    throw new IntegrityError('plaintext length mismatch');
  }
  return { header, payload };
}
