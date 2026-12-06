import { describe, expect, it } from 'vitest';
import { CONTENT_CREATION_BUDGET } from '../src/index';

describe('content-creation budget', () => {
  it('stays below GitHub documented secondary limits (80/min, 500/h)', () => {
    expect(CONTENT_CREATION_BUDGET.perMinute).toBeLessThan(80);
    expect(CONTENT_CREATION_BUDGET.perHour).toBeLessThan(500);
  });
});
