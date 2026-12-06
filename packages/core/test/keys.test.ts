import { describe, expect, it } from 'vitest';
import { isObjectPath, newFileId, newObjectPath } from '../src/index';
import { seededRng } from './helpers';

describe('ids and object paths', () => {
  it('generates 128-bit hex ids and meaningless sharded paths', () => {
    expect(newFileId()).toMatch(/^[0-9a-f]{32}$/);
    const c = newObjectPath('chunk', seededRng(1));
    const t = newObjectPath('thumbs');
    expect(c).toMatch(/^c\/[0-9a-f]{2}\/[0-9a-f]{32}$/);
    expect(t).toMatch(/^t\//);
    expect(c.slice(2, 4)).toBe(c.slice(5, 7));
    expect(isObjectPath(c)).toBe(true);
    expect(isObjectPath(t)).toBe(true);
    expect(isObjectPath('c/00/' + 'f'.repeat(32))).toBe(false);
    expect(isObjectPath('x/ff/' + 'f'.repeat(32))).toBe(false);
    expect(isObjectPath('../etc/passwd')).toBe(false);
  });
});
