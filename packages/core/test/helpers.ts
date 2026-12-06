import type { Bytes, KdfParams, Rng } from '../src/index';
import { KDF_MIN } from '../src/index';

/** Deterministic xorshift32 byte stream. For test vectors only — never for real keys. */
export function seededRng(seed: number): Rng {
  let s = seed >>> 0 || 1;
  return (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      s ^= s << 13;
      s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5;
      s >>>= 0;
      out[i] = s & 0xff;
    }
    return out;
  };
}

export function bytesOf(...values: number[]): Bytes {
  return new Uint8Array(values);
}

/** The SPEC minimum (64 MiB, t=3). Real Argon2id, ~0.1–0.5 s per call. */
export function minKdf(seed = 7): KdfParams {
  return { alg: 'argon2id', ...KDF_MIN, salt: seededRng(seed)(16) };
}

export async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const v of it) out.push(v);
  return out;
}

export const FILE_A = '00112233445566778899aabbccddeeff';
export const FILE_B = 'ffeeddccbbaa99887766554433221100';
