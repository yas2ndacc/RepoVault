/**
 * HEIC/HEIF decoding for browsers without native support (Chrome, Firefox). Runs in the media
 * worker, lazy-loaded on the first HEIC file: libheif (LGPL-3.0) JS glue plus a separately served
 * 1.4 MB .wasm. The glue can't fetch the wasm itself in a module worker, so we hand it the bytes.
 */
import wasmUrl from 'libheif-js/libheif-wasm/libheif.wasm?url';

type HeifImage = {
  get_width(): number;
  get_height(): number;
  display(
    img: { data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number },
    cb: (r: unknown) => void,
  ): void;
  free(): void;
};
type HeifModule = { HeifDecoder: new () => { decode(buf: Uint8Array): HeifImage[] } };

let mod: Promise<HeifModule> | null = null;

async function fetchWasm(): Promise<ArrayBuffer> {
  const r = await fetch(wasmUrl);
  if (!r.ok) throw new Error(`libheif.wasm: HTTP ${r.status}`);
  return r.arrayBuffer();
}

function load(wasmSource: () => Promise<ArrayBuffer>): Promise<HeifModule> {
  mod ??= (async () => {
    const [glue, wasm] = await Promise.all([
      import('libheif-js/libheif-wasm/libheif.js'),
      wasmSource(),
    ]);
    const factory = (
      glue as { default: (o: { wasmBinary: ArrayBuffer }) => HeifModule | Promise<HeifModule> }
    ).default;
    return await factory({ wasmBinary: wasm });
  })();
  mod.catch(() => (mod = null));
  return mod;
}

export type Rgba = { data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number };

/** Decode the primary image of a HEIC file to RGBA pixels. */
export async function decodeHeicRgba(
  bytes: Uint8Array,
  wasmSource: () => Promise<ArrayBuffer> = fetchWasm,
): Promise<Rgba> {
  const lib = await load(wasmSource);
  const images = new lib.HeifDecoder().decode(bytes);
  const img = images[0];
  if (!img) throw new Error('no image in HEIC file');
  try {
    const width = img.get_width();
    const height = img.get_height();
    const data = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) =>
      img.display({ data, width, height }, (r) =>
        r ? resolve() : reject(new Error('HEIC decode failed')),
      ),
    );
    return { data, width, height };
  } finally {
    for (const i of images) i.free();
  }
}

export async function decodeHeic(file: Blob): Promise<ImageBitmap> {
  const { data, width, height } = await decodeHeicRgba(new Uint8Array(await file.arrayBuffer()));
  return createImageBitmap(new ImageData(data, width, height));
}
