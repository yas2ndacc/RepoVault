/**
 * Media helpers that run inside Web Workers (no DOM): streaming SHA-256, EXIF metadata,
 * thumbnails via createImageBitmap + OffscreenCanvas, and chunk encryption.
 * Video posters need a <video> element and are made on the main thread (see video.ts).
 */
import {
  type Classified,
  type CompressionAlg,
  type EncryptedChunk,
  blobSource,
  encryptChunkAt,
  gzipCodec,
} from '@repovault/core';
import { createSHA256 } from 'hash-wasm';
import { lazyZstd } from './zstd';
import type { MediaInfo } from './uploader';

const HASH_SLICE = 4 * 1024 * 1024;

/** Full-file SHA-256, reading 4 MiB at a time (never the whole file in memory). */
export async function sha256File(file: Blob): Promise<string> {
  const h = await createSHA256();
  h.init();
  for (let off = 0; off < file.size; off += HASH_SLICE) {
    h.update(new Uint8Array(await file.slice(off, off + HASH_SLICE).arrayBuffer()));
  }
  return h.digest('hex');
}

export async function encryptChunk(
  file: Blob,
  index: number,
  o: { key: CryptoKey; fileId: string; chunkSize: number; compression: CompressionAlg },
): Promise<EncryptedChunk> {
  return encryptChunkAt(blobSource(file), index, {
    key: o.key,
    fileId: o.fileId,
    chunkSize: o.chunkSize,
    codec: o.compression === 'gzip' ? gzipCodec : o.compression === 'zstd' ? lazyZstd : null,
  });
}

export const THUMB_PX = 400;
export const PREVIEW_PX = 1600;
const PREVIEW_MIN_BYTES = 2 * 1024 * 1024;
const QUALITY = 0.75;

/** WebP where the encoder exists, else JPEG (Safari's OffscreenCanvas can't encode WebP). */
export async function encodeScaled(bitmap: ImageBitmap, maxSide: number): Promise<Uint8Array> {
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d context');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  let blob = await canvas.convertToBlob({ type: 'image/webp', quality: QUALITY });
  if (blob.type !== 'image/webp')
    blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: QUALITY });
  return new Uint8Array(await blob.arrayBuffer());
}

type Exif = {
  DateTimeOriginal?: Date;
  CreateDate?: Date;
  ExifImageWidth?: number;
  ExifImageHeight?: number;
};

async function readExif(file: Blob): Promise<Exif | null> {
  try {
    const exifr = await import('exifr/dist/lite.esm.mjs');
    return ((await exifr.default.parse(file, [
      'DateTimeOriginal',
      'CreateDate',
      'ExifImageWidth',
      'ExifImageHeight',
    ])) ?? null) as Exif | null;
  } catch {
    return null;
  }
}

/** Decode any image the browser supports, plus HEIC via libheif. Upright (EXIF orientation applied). */
async function decodeImage(file: Blob, c: Classified): Promise<ImageBitmap | null> {
  try {
    // 'from-image' applies the EXIF orientation, so portrait photos aren't sideways.
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    if (c.mime !== 'image/heic' && c.mime !== 'image/heif') return null;
  }
  // HEIC stores orientation as a container transform that libheif already applies.
  return import('./heic').then((m) => m.decodeHeic(file)).catch(() => null);
}

/** SPEC §6.2 Space Saver: AVIF quality ~65. */
export const AVIF_QUALITY = 65;

export type Pixels = { data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number };

/** Encode RGBA pixels as AVIF (lazy @jsquash/avif, single-threaded without COEP). */
export async function encodeAvif(img: Pixels): Promise<Uint8Array> {
  const { default: encode } = await import('@jsquash/avif/encode');
  return new Uint8Array(await encode(img as ImageData, { quality: AVIF_QUALITY, speed: 7 }));
}

/** Space Saver: the image re-encoded as AVIF, or null if it can't be decoded. */
export async function toAvif(file: Blob, c: Classified): Promise<Uint8Array | null> {
  const bitmap = await decodeImage(file, c);
  if (!bitmap) return null;
  let img: Pixels;
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    img = ctx.getImageData(0, 0, bitmap.width, bitmap.height) as unknown as Pixels;
  } finally {
    bitmap.close();
  }
  return encodeAvif(img);
}

/** Image metadata and thumbnails. HEIC falls back to libheif where the browser can't decode it. */
export async function analyzeImage(file: Blob, c: Classified): Promise<MediaInfo> {
  const info: MediaInfo = {};
  const exif = await readExif(file);
  const taken = exif?.DateTimeOriginal ?? exif?.CreateDate;
  if (taken instanceof Date && !Number.isNaN(taken.getTime()))
    info.capturedAt = taken.toISOString();
  const bitmap = await decodeImage(file, c);
  if (!bitmap) {
    if (exif?.ExifImageWidth) info.width = exif.ExifImageWidth;
    if (exif?.ExifImageHeight) info.height = exif.ExifImageHeight;
    return info;
  }
  try {
    info.width = bitmap.width;
    info.height = bitmap.height;
    info.thumb = await encodeScaled(bitmap, THUMB_PX);
    if (file.size > PREVIEW_MIN_BYTES && Math.max(bitmap.width, bitmap.height) > PREVIEW_PX) {
      info.preview = await encodeScaled(bitmap, PREVIEW_PX);
    }
  } finally {
    bitmap.close();
  }
  return info;
}

/** Turn a decoded frame (e.g. a video poster from the main thread) into a thumbnail. */
export async function thumbFromBitmap(bitmap: ImageBitmap): Promise<Uint8Array> {
  try {
    return await encodeScaled(bitmap, THUMB_PX);
  } finally {
    bitmap.close();
  }
}
