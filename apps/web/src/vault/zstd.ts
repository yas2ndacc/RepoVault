/**
 * Lazy zstd (ADR-007: @bokuweb/zstd-wasm, MIT, ~300 KB wasm). Loaded on first use, in the media
 * worker for uploads and on the page for reads. `lazyZstd` satisfies the core Codec interface
 * before the WASM is loaded, so callers can list it unconditionally.
 */
import { type Codec, makeZstdCodec } from '@repovault/core';

let loaded: Promise<Codec> | null = null;

export function loadZstd(): Promise<Codec> {
  loaded ??= (async () => {
    const z = await import('@bokuweb/zstd-wasm');
    await z.init();
    return makeZstdCodec(z);
  })();
  loaded.catch(() => (loaded = null));
  return loaded;
}

export const lazyZstd: Codec = {
  alg: 'zstd',
  compress: async (data) => (await loadZstd()).compress(data),
  decompress: async (data, n) => (await loadZstd()).decompress(data, n),
};
