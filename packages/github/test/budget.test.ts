import { describe, expect, it } from 'vitest';
import { RateBudget } from '../src/index';

function clock() {
  let t = 0;
  const waits: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      waits.push(ms);
      t += ms;
    },
    advance: (ms: number) => (t += ms),
    waits,
  };
}

describe('RateBudget', () => {
  it('lets requests through under the per-minute limit, then waits for the window', async () => {
    const c = clock();
    const b = new RateBudget(3, 100, c.now, c.sleep);
    for (let i = 0; i < 3; i++) await b.acquire();
    expect(c.waits).toEqual([]);
    expect(b.stats()).toMatchObject({ lastMinute: 3, lastHour: 3 });
    const paused: number[] = [];
    await b.acquire((ms) => paused.push(ms));
    expect(paused).toEqual([60_000]);
    expect(c.now()).toBe(60_000);
  });

  it('enforces the hourly limit across minutes', async () => {
    const c = clock();
    const b = new RateBudget(100, 4, c.now, c.sleep);
    for (let i = 0; i < 4; i++) {
      await b.acquire();
      c.advance(10 * 60_000);
    }
    expect(b.waitMs()).toBe(20 * 60_000);
    c.advance(20 * 60_000);
    expect(b.waitMs()).toBe(0);
    expect(b.stats().lastHour).toBe(3);
  });

  it('defaults to 70/min and 450/hour', () => {
    expect(new RateBudget().stats()).toMatchObject({ perMinute: 70, perHour: 450 });
  });
});
