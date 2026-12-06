import { describe, expect, it } from 'vitest';
import { classify, kindOf, utf8 } from '../src/index';

const b = (...v: number[]) => new Uint8Array(v);
const ftyp = (brand: string) => new Uint8Array([0, 0, 0, 24, ...utf8('ftyp'), ...utf8(brand)]);

describe('classify', () => {
  it.each([
    [b(0xff, 0xd8, 0xff, 0xe0), '', 'x', 'image/jpeg', 'image'],
    [b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), '', 'x', 'image/png', 'image'],
    [utf8('GIF89a'), '', 'x', 'image/gif', 'image'],
    [
      new Uint8Array([...utf8('RIFF'), 0, 0, 0, 0, ...utf8('WEBP')]),
      '',
      'x',
      'image/webp',
      'image',
    ],
    [new Uint8Array([...utf8('RIFF'), 0, 0, 0, 0, ...utf8('WAVE')]), '', 'x', 'audio/wav', 'audio'],
    [
      new Uint8Array([...utf8('RIFF'), 0, 0, 0, 0, ...utf8('AVI ')]),
      '',
      'x',
      'video/x-msvideo',
      'video',
    ],
    [utf8('BM..'), '', 'x', 'image/bmp', 'image'],
    [b(0x49, 0x49, 0x2a, 0), '', 'x', 'image/tiff', 'image'],
    [ftyp('heic'), 'application/octet-stream', 'IMG_1.HEIC', 'image/heic', 'image'],
    [ftyp('mif1'), '', 'x', 'image/heif', 'image'],
    [ftyp('avif'), '', 'x', 'image/avif', 'image'],
    [ftyp('qt  '), '', 'x', 'video/quicktime', 'video'],
    [ftyp('isom'), '', 'x', 'video/mp4', 'video'],
    [ftyp('M4A '), '', 'x', 'audio/mp4', 'audio'],
    [ftyp('crx '), '', 'x', 'image/x-canon-cr3', 'image'],
    [b(0x1a, 0x45, 0xdf, 0xa3), '', 'x', 'video/webm', 'video'],
    [utf8('ID3'), '', 'x', 'audio/mpeg', 'audio'],
    [utf8('fLaC'), '', 'x', 'audio/flac', 'audio'],
    [utf8('OggS'), '', 'x', 'audio/ogg', 'audio'],
    [utf8('%PDF-1.7'), '', 'x', 'application/pdf', 'document'],
    [b(0x50, 0x4b, 3, 4), '', 'a.zip', 'application/zip', 'other'],
    [
      b(0x50, 0x4b, 3, 4),
      '',
      'report.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'document',
    ],
    [b(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c), '', 'x', 'application/x-7z-compressed', 'other'],
    [b(0x1f, 0x8b), '', 'x', 'application/gzip', 'other'],
    [utf8('a,b\n'), 'text/csv', 'x.csv', 'text/csv', 'document'],
    [utf8('???'), '', 'raw.dng', 'image/x-adobe-dng', 'image'],
    [utf8('???'), '', 'noext', 'application/octet-stream', 'other'],
  ] as const)('%#: %s', (head, mime, name, expMime, expKind) => {
    expect(classify(head, mime, name)).toEqual({ mime: expMime, kind: expKind });
  });

  it('maps MIME families to kinds', () => {
    expect(kindOf('application/vnd.ms-excel')).toBe('document');
    expect(kindOf('application/octet-stream')).toBe('other');
  });
});
