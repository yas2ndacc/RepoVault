/**
 * Compression codecs and policy (SPEC §6.2). Compression always happens before encryption.
 * zstd arrives in Phase 5 behind the same `Codec` interface. gzip uses the native
 * CompressionStream, so it's available everywhere and in the Python stdlib.
 */
import { type Bytes, concat } from './bytes';
import { MIN_COMPRESSION_SAVING } from './constants';
import { IntegrityError } from './errors';

export type CompressionAlg = 'none' | 'zstd' | 'gzip';

export interface Codec {
  readonly alg: Exclude<CompressionAlg, 'none'>;
  compress(data: Uint8Array): Promise<Bytes>;
  /** Must throw IntegrityError if the output would exceed or not equal `expectedLength`. */
  decompress(data: Uint8Array, expectedLength: number): Promise<Bytes>;
}

async function pipe(
  data: Uint8Array,
  stream: GenericTransformStream,
  limit: number,
): Promise<Bytes> {
  const writer = stream.writable.getWriter();
  const done = writer.write(new Uint8Array(data)).then(() => writer.close());
  done.catch(() => undefined); // surfaced via the reader below
  const reader = (stream.readable as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel();
        throw new IntegrityError('decompressed data exceeds declared length');
      }
      parts.push(value);
    }
  } catch (e) {
    if (e instanceof IntegrityError) throw e;
    throw new IntegrityError('corrupt compressed data');
  }
  return concat(...parts);
}

export const gzipCodec: Codec = {
  alg: 'gzip',
  compress: (data) => pipe(data, new CompressionStream('gzip'), Number.MAX_SAFE_INTEGER),
  async decompress(data, expectedLength) {
    const out = await pipe(data, new DecompressionStream('gzip'), expectedLength);
    if (out.length !== expectedLength) throw new IntegrityError('decompressed length mismatch');
    return out;
  },
};

/** The two calls core needs from a zstd implementation (e.g. `@bokuweb/zstd-wasm`, initialised). */
export interface ZstdLib {
  compress(data: Uint8Array, level?: number): Uint8Array;
  decompress(data: Uint8Array, opts?: { defaultHeapSize?: number }): Uint8Array;
}

/** zstd level for file chunks: a good ratio at worker-friendly speed on 8 MiB chunks. */
export const ZSTD_LEVEL = 6;

/** zstd behind the Codec interface. Core stays dependency-free; the app injects the WASM library. */
export function makeZstdCodec(lib: ZstdLib, level = ZSTD_LEVEL): Codec {
  return {
    alg: 'zstd',
    compress: async (data) => new Uint8Array(lib.compress(data, level)),
    async decompress(data, expectedLength) {
      let out: Uint8Array;
      try {
        out = lib.decompress(data, { defaultHeapSize: Math.max(1, expectedLength) });
      } catch {
        throw new IntegrityError('corrupt compressed data');
      }
      if (out.length !== expectedLength) throw new IntegrityError('decompressed length mismatch');
      return new Uint8Array(out);
    },
  };
}

/** Keep compressed output only if it saves ≥ 5% (SPEC §6.2). */
export function worthCompressing(originalLength: number, compressedLength: number): boolean {
  return compressedLength <= originalLength * (1 - MIN_COMPRESSION_SAVING);
}

const ALREADY_COMPRESSED_EXT = new Set(
  'jpg jpeg png webp avif heic heif gif mp4 m4v mov webm mkv mp3 m4a aac ogg opus flac zip 7z rar gz bz2 xz zst docx xlsx pptx odt ods odp epub pdf jxl'.split(
    ' ',
  ),
);
const COMPRESSIBLE_EXT = new Set(
  'txt md csv tsv json jsonl ndjson xml svg html htm css js mjs ts tsx jsx py java c h cpp rs go rb php sh sql log yaml yml toml ini bmp tif tiff wav aiff psd dng cr2 cr3 nef arw orf raf rw2 srt vtt ics vcf'.split(
    ' ',
  ),
);

/**
 * Which compression a file *should* get by default. The pipeline still stores each chunk
 * uncompressed when compression saves < 5%.
 */
export function compressionPolicy(mime: string, name: string): CompressionAlg {
  const ext = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
  const type = mime.toLowerCase().split(';')[0]?.trim() ?? '';
  if (ALREADY_COMPRESSED_EXT.has(ext)) return 'none';
  if (COMPRESSIBLE_EXT.has(ext)) return 'zstd';
  if (
    /^(image\/(jpeg|png|webp|avif|heic|heif|gif)|video\/|audio\/(mpeg|mp4|aac|ogg|opus|flac|webm))/.test(
      type,
    )
  ) {
    return 'none';
  }
  if (/^(text\/|image\/(bmp|tiff|svg\+xml)|audio\/(wav|x-wav|aiff))/.test(type)) return 'zstd';
  if (/^application\/(json|xml|sql|x-ndjson|javascript|x-yaml|toml)/.test(type)) return 'zstd';
  return 'none';
}
