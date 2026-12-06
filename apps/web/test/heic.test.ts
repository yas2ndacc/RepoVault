import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { decodeHeicRgba } from '../src/vault/heic';

const require = createRequire(import.meta.url);

describe('HEIC decoding (libheif wasm)', () => {
  it('decodes a HEIC made by macOS sips to RGBA pixels', async () => {
    const heic = new Uint8Array(
      await readFile(new URL('./fixtures/gradient.heic', import.meta.url)),
    );
    const wasmPath = require.resolve('libheif-js/libheif-wasm/libheif.wasm');
    const img = await decodeHeicRgba(
      heic,
      async () => (await readFile(wasmPath)).buffer as ArrayBuffer,
    );
    expect([img.width, img.height]).toEqual([64, 48]);
    expect(img.data.length).toBe(64 * 48 * 4);
    // gradient: red rises left→right, green top→bottom, blue ~128 (lossy, so approximately)
    const px = (x: number, y: number) =>
      Array.from(img.data.slice((y * 64 + x) * 4, (y * 64 + x) * 4 + 4));
    expect(px(60, 2)[0]).toBeGreaterThan(200);
    expect(px(2, 2)[0]).toBeLessThan(40);
    expect(px(2, 45)[1]).toBeGreaterThan(190);
    expect(Math.abs(px(30, 20)[2]! - 128)).toBeLessThan(20);
    expect(px(30, 20)[3]).toBe(255);
  });
});
