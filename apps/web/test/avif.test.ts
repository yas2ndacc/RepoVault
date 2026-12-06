import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { encodeAvif } from '../src/vault/media';

// Node can't fetch the wasm by URL: hand the compiled module to the encoder (browsers fetch it).
beforeAll(async () => {
  const pkg = dirname(createRequire(import.meta.url).resolve('@jsquash/avif/package.json'));
  const mod = await WebAssembly.compile(await readFile(join(pkg, 'codec/enc/avif_enc.wasm')));
  await (await import('@jsquash/avif/encode')).init(mod);
});

describe('Space Saver AVIF encoder', () => {
  it('encodes RGBA pixels to a valid AVIF file', async () => {
    const w = 96;
    const h = 64;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) data.set([x * 2, y * 3, 128, 255], (y * w + x) * 4);
    const avif = await encodeAvif({ data, width: w, height: h });
    expect(new TextDecoder().decode(avif.subarray(4, 12))).toBe('ftypavif');
    expect(avif.length).toBeLessThan(data.length / 10);
  }, 60_000);
});
