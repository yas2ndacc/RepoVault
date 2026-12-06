/**
 * Streaming file encryption/decryption (SPEC §5.3, §6.1). Memory is O(chunk size): the source is
 * read one slice at a time and each chunk is yielded before the next is read.
 */
import { type Bytes, copy } from './bytes';
import { type Codec, type CompressionAlg, worthCompressing } from './compression';
import { CHUNK_SIZE } from './constants';
import { IntegrityError, InvalidArgumentError, UnsupportedError } from './errors';
import { fileIdBytes } from './keys';
import { decodeRvc1, encodeRvc1 } from './rvc1';
import type { Rng } from './bytes';

export type ByteSource = {
  readonly size: number;
  read(start: number, end: number): Promise<Uint8Array>;
};

export function blobSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    read: async (start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer()),
  };
}

export function bytesSource(bytes: Uint8Array): ByteSource {
  return { size: bytes.length, read: async (start, end) => bytes.subarray(start, end) };
}

export function validateChunkSize(chunkSize: number): void {
  if (!Number.isInteger(chunkSize) || chunkSize < CHUNK_SIZE.min || chunkSize > CHUNK_SIZE.max) {
    throw new InvalidArgumentError('chunk size must be an integer between 4 and 16 MiB');
  }
}

/** An empty file is still one (empty) chunk, so every file has a final chunk to verify. */
export function chunkCount(size: number, chunkSize: number): number {
  return Math.max(1, Math.ceil(size / chunkSize));
}

/** Which chunk holds byte `offset` (for Range requests in the streaming service worker). */
export function chunkIndexForOffset(offset: number, chunkSize: number): number {
  return Math.floor(offset / chunkSize);
}

export type EncryptOptions = {
  key: CryptoKey;
  fileId: string;
  chunkSize?: number;
  /** null/undefined → store as-is. */
  codec?: Codec | null;
  rng?: Rng;
  /** Tests only: bypass the min chunk size so vectors stay tiny. */
  unsafeAllowSmallChunks?: boolean;
};

export type EncryptedChunk = {
  index: number;
  total: number;
  bytes: Bytes;
  plainSize: number;
  encSize: number;
  compressed: boolean;
};

function checkChunkSize(o: EncryptOptions): number {
  const chunkSize = o.chunkSize ?? CHUNK_SIZE.default;
  if (!o.unsafeAllowSmallChunks) validateChunkSize(chunkSize);
  else if (!Number.isInteger(chunkSize) || chunkSize < 1)
    throw new InvalidArgumentError('bad chunk size');
  return chunkSize;
}

/**
 * Encrypt chunk `index` of `source` on its own. Chunks are independent, so a worker pool can do
 * them in parallel and an interrupted upload can redo just one.
 */
export async function encryptChunkAt(
  source: ByteSource,
  index: number,
  o: EncryptOptions,
): Promise<EncryptedChunk> {
  const chunkSize = checkChunkSize(o);
  const total = chunkCount(source.size, chunkSize);
  if (!Number.isInteger(index) || index < 0 || index >= total)
    throw new InvalidArgumentError('chunk index out of range');
  const start = index * chunkSize;
  const plain = await source.read(start, Math.min(source.size, start + chunkSize));
  let payload: Uint8Array = plain;
  let compressed = false;
  if (o.codec) {
    const c = await o.codec.compress(plain);
    if (worthCompressing(plain.length, c.length)) {
      payload = c;
      compressed = true;
    }
  }
  const bytes = await encodeRvc1(o.key, fileIdBytes(o.fileId), payload, {
    index,
    total,
    plainLength: plain.length,
    compressed,
    ...(o.rng ? { rng: o.rng } : {}),
  });
  return { index, total, bytes, plainSize: plain.length, encSize: bytes.length, compressed };
}

export async function* encryptFile(
  source: ByteSource,
  o: EncryptOptions,
): AsyncGenerator<EncryptedChunk> {
  const total = chunkCount(source.size, checkChunkSize(o));
  for (let index = 0; index < total; index++) yield encryptChunkAt(source, index, o);
}

export type DecryptOptions = {
  key: CryptoKey;
  fileId: string;
  /** Chunk count from the (authenticated) manifest entry. */
  total: number;
  /** The file's `transform.compression`. */
  compression: CompressionAlg;
  codecs?: readonly Codec[];
};

function codecFor(o: DecryptOptions): Codec | null {
  if (o.compression === 'none') return null;
  const c = o.codecs?.find((x) => x.alg === o.compression);
  if (!c) throw new UnsupportedError(`no codec for ${o.compression}`);
  return c;
}

/** Decrypt a single chunk at a known position. */
export async function decryptChunk(
  bytes: Uint8Array,
  index: number,
  o: DecryptOptions,
): Promise<Bytes> {
  const { header, payload } = await decodeRvc1(o.key, fileIdBytes(o.fileId), bytes, {
    index,
    total: o.total,
  });
  if (!header.compressed) return payload;
  const codec = codecFor(o);
  if (!codec) throw new IntegrityError('compressed chunk in an uncompressed file');
  return codec.decompress(payload, header.plainLength);
}

/** Decrypt a whole file chunk by chunk. A missing chunk (fetch throws) aborts the stream. */
export async function* decryptFile(
  fetchChunk: (index: number) => Promise<Uint8Array>,
  o: DecryptOptions,
): AsyncGenerator<Bytes> {
  if (!Number.isInteger(o.total) || o.total < 1) throw new IntegrityError('file has no chunks');
  for (let i = 0; i < o.total; i++) yield copy(await decryptChunk(await fetchChunk(i), i, o));
}
