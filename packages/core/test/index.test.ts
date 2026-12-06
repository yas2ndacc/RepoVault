import { describe, expect, it } from 'vitest';
import { FORMAT_NAME, FORMAT_VERSION, RVC1_MAGIC } from '../src/index';

describe('format identifiers', () => {
  it('match the spec', () => {
    expect(FORMAT_NAME).toBe('repovault');
    expect(FORMAT_VERSION).toBe(1);
    expect(RVC1_MAGIC).toHaveLength(4);
  });
});
