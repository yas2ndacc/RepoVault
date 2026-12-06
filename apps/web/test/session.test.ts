import { describe, expect, it } from 'vitest';
import { Session, SignedOutError } from '../src/lib/session';

type Reply = { status: number; body?: unknown };

function fakeFetch(replies: Reply[]) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = replies.shift() ?? { status: 500 };
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { fn, calls };
}

const tok = (t: string, expiresAt: number) => ({
  status: 200,
  body: { access_token: t, expires_at: expiresAt, login: 'octo', avatar_url: 'https://a' },
});

describe('Session', () => {
  it('POSTs with the CSRF header, caches in memory and re-fetches near expiry', async () => {
    let now = 1_000_000;
    const { fn, calls } = fakeFetch([
      tok('ghu_1', now + 3_600_000),
      tok('ghu_2', now + 10_000_000),
    ]);
    const s = new Session(fn, () => now);
    expect((await s.ensure()).token).toBe('ghu_1');
    expect(await s.tokenProvider.get()).toBe('ghu_1');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-rv-csrf': '1' },
    });
    now += 3_600_000 - 5 * 60_000; // inside the 6-minute early window
    expect(await s.tokenProvider.get()).toBe('ghu_2');
    expect(calls).toHaveLength(2);
  });

  it('retries a 409 (refresh rotated by another tab) and signs out on 401', async () => {
    const { fn } = fakeFetch([{ status: 409 }, tok('ghu_x', Date.now() + 3_600_000)]);
    expect((await new Session(fn).ensure()).token).toBe('ghu_x');
    const out = fakeFetch([{ status: 401 }]);
    await expect(new Session(out.fn).ensure()).rejects.toBeInstanceOf(SignedOutError);
    const stuck = fakeFetch([{ status: 409 }, { status: 409 }, { status: 409 }]);
    await expect(new Session(stuck.fn).ensure()).rejects.toBeInstanceOf(SignedOutError);
    const down = fakeFetch([{ status: 503 }]);
    await expect(new Session(down.fn).ensure()).rejects.toThrow(/unavailable/);
  });

  it('refresh(stale) returns a newer token, or signs out if GitHub rejected the only one we have', async () => {
    const exp = Date.now() + 3_600_000;
    const { fn } = fakeFetch([tok('ghu_a', exp), tok('ghu_b', exp), tok('ghu_b', exp)]);
    const s = new Session(fn);
    await s.ensure();
    expect(await s.tokenProvider.refresh('ghu_a')).toBe('ghu_b');
    expect(await s.tokenProvider.refresh('ghu_old')).toBe('ghu_b'); // someone already refreshed
    await expect(s.tokenProvider.refresh('ghu_b')).rejects.toBeInstanceOf(SignedOutError);
  });

  it('logout clears memory and calls the Worker even if it fails', async () => {
    const { fn, calls } = fakeFetch([tok('ghu_1', Date.now() + 3_600_000)]);
    const s = new Session(fn);
    await s.ensure();
    await s.logout();
    expect(s.info).toBeNull();
    expect(calls[1]).toMatchObject({ url: '/api/auth/logout', init: { method: 'POST' } });
  });
});
