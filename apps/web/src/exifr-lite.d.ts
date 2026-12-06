// exifr's lite build has no own .d.ts; it exposes the same API as the main entry.
declare module 'exifr/dist/lite.esm.mjs' {
  import exifr from 'exifr';
  export default exifr;
}

declare module 'libheif-js/libheif-wasm/libheif.js' {
  const factory: (o: { wasmBinary: ArrayBuffer }) => unknown;
  export default factory;
}
