import { beforeAll, describe, expect, it } from 'vitest';
import {
  IntegrityError,
  buildPack,
  importHkdfKey,
  openPackRecord,
  thumbKey,
  utf8,
} from '../src/index';
import { FILE_A, FILE_B, seededRng } from './helpers';

let kA: CryptoKey;
let kB: CryptoKey;
beforeAll(async () => {
  const dek = await importHkdfKey(seededRng(6)(32));
  kA = await thumbKey(dek, FILE_A);
  kB = await thumbKey(dek, FILE_B);
});

describe('thumbnail packs', () => {
  it('packs records back to back and opens each by offset', async () => {
    const { bytes, entries } = await buildPack([
      { fileId: FILE_A, kind: 'thumb', key: kA, data: utf8('thumb-a') },
      { fileId: FILE_A, kind: 'preview', key: kA, data: utf8('preview-a!') },
      { fileId: FILE_B, kind: 'thumb', key: kB, data: utf8('b') },
    ]);
    expect(entries.map((e) => [e.offset, e.length])).toEqual([
      [0, 35],
      [35, 38],
      [73, 29],
    ]);
    expect(bytes.length).toBe(102);
    const dec = new TextDecoder();
    expect(dec.decode(await openPackRecord(bytes, entries[1]!, kA))).toBe('preview-a!');
    expect(dec.decode(await openPackRecord(bytes, entries[2]!, kB))).toBe('b');
  });

  it('binds records to fileId and kind, and bounds-checks offsets', async () => {
    const { bytes, entries } = await buildPack([
      { fileId: FILE_A, kind: 'thumb', key: kA, data: utf8('t') },
    ]);
    const e = entries[0]!;
    await expect(openPackRecord(bytes, { ...e, kind: 'preview' }, kA)).rejects.toThrow(
      IntegrityError,
    );
    await expect(openPackRecord(bytes, { ...e, fileId: FILE_B }, kB)).rejects.toThrow(
      IntegrityError,
    );
    await expect(openPackRecord(bytes, { ...e, length: e.length + 1 }, kA)).rejects.toThrow(
      IntegrityError,
    );
    await expect(openPackRecord(bytes, { ...e, offset: -1 }, kA)).rejects.toThrow(IntegrityError);
    await expect(openPackRecord(bytes, { ...e, length: 10 }, kA)).rejects.toThrow(IntegrityError);
  });
});
