/**
 * Sliding-window budget for content-creating requests (SPEC §6.4, ADR-005): ≤ 70/min, ≤ 450/hour
 * by default. `acquire()` resolves when a request may be sent; callers show the wait in the UI.
 * Per tab: two tabs uploading at once can exceed it, and then GitHub's secondary limit plus the
 * throttling plugin's `retry-after` handling take over.
 */
import { CONTENT_CREATION_BUDGET } from './constants';

export type BudgetStats = {
  lastMinute: number;
  lastHour: number;
  perMinute: number;
  perHour: number;
};

export class RateBudget {
  private stamps: number[] = [];

  constructor(
    readonly perMinute: number = CONTENT_CREATION_BUDGET.perMinute,
    readonly perHour: number = CONTENT_CREATION_BUDGET.perHour,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
  ) {}

  private prune(t: number): void {
    const hourAgo = t - 3_600_000;
    while (this.stamps.length && (this.stamps[0] ?? 0) <= hourAgo) this.stamps.shift();
  }

  /** Milliseconds until one more request fits (0 if it fits now). */
  waitMs(): number {
    const t = this.now();
    this.prune(t);
    const minuteAgo = t - 60_000;
    const inMinute = this.stamps.filter((s) => s > minuteAgo);
    let wait = 0;
    if (inMinute.length >= this.perMinute)
      wait = Math.max(wait, (inMinute[inMinute.length - this.perMinute] ?? t) + 60_000 - t);
    if (this.stamps.length >= this.perHour) {
      wait = Math.max(wait, (this.stamps[this.stamps.length - this.perHour] ?? t) + 3_600_000 - t);
    }
    return Math.max(0, wait);
  }

  /** Wait for capacity, then record the request. `onWait` reports pauses (for the UI). */
  async acquire(onWait?: (ms: number) => void): Promise<void> {
    for (;;) {
      const ms = this.waitMs();
      if (ms === 0) break;
      onWait?.(ms);
      await this.sleep(ms);
    }
    this.stamps.push(this.now());
  }

  stats(): BudgetStats {
    const t = this.now();
    this.prune(t);
    return {
      lastMinute: this.stamps.filter((s) => s > t - 60_000).length,
      lastHour: this.stamps.length,
      perMinute: this.perMinute,
      perHour: this.perHour,
    };
  }
}
