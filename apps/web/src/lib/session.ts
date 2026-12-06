/**
 * GitHub access token, held in memory only (SPEC §4.2). Fetched from the Worker, which keeps the
 * encrypted refresh token in an HttpOnly cookie. Refreshes are serialized across tabs with the
 * Web Locks API, because GitHub refresh tokens are single-use (ADR-009).
 */
import type { TokenProvider } from '@repovault/github';

export type SessionInfo = { token: string; expiresAt: number; login: string; avatarUrl: string };

export class SignedOutError extends Error {
  constructor() {
    super('signed out');
    this.name = 'SignedOutError';
  }
}

/** Re-fetch when the token has less than this left (the Worker refreshes below 5 min). */
const EARLY_MS = 6 * 60 * 1000;

type Fetch = typeof fetch;

export class Session {
  private cached: SessionInfo | null = null;

  constructor(
    private readonly fetchImpl: Fetch = (...a) => fetch(...a),
    private readonly now: () => number = Date.now,
  ) {}

  get info(): SessionInfo | null {
    return this.cached;
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const locks = (globalThis.navigator as Navigator | undefined)?.locks;
    return locks ? (locks.request('rv-token', fn) as Promise<T>) : fn();
  }

  private async fetchToken(attempt = 0): Promise<SessionInfo> {
    const res = await this.fetchImpl('/api/auth/token', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-rv-csrf': '1' },
    });
    if (res.status === 409 && attempt < 2) {
      // Another tab rotated the refresh token; the browser now has the newer cookie.
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
      return this.fetchToken(attempt + 1);
    }
    if (res.status === 401 || res.status === 409) {
      this.cached = null;
      throw new SignedOutError();
    }
    if (!res.ok) throw new Error(`auth service unavailable (${res.status})`);
    const j = (await res.json()) as {
      access_token: string;
      expires_at: number;
      login: string;
      avatar_url: string;
    };
    this.cached = {
      token: j.access_token,
      expiresAt: j.expires_at,
      login: j.login,
      avatarUrl: j.avatar_url,
    };
    return this.cached;
  }

  /** Current session, or SignedOutError. */
  async ensure(): Promise<SessionInfo> {
    const c = this.cached;
    if (c && c.expiresAt - this.now() > EARLY_MS) return c;
    return this.withLock(async () => {
      const again = this.cached;
      if (again && again.expiresAt - this.now() > EARLY_MS) return again;
      return this.fetchToken();
    });
  }

  readonly tokenProvider: TokenProvider = {
    get: async () => (await this.ensure()).token,
    refresh: (stale) =>
      this.withLock(async () => {
        if (this.cached && this.cached.token !== stale) return this.cached.token;
        const fresh = await this.fetchToken();
        if (fresh.token === stale) throw new SignedOutError(); // GitHub rejected the token the Worker holds
        return fresh.token;
      }),
  };

  async logout(): Promise<void> {
    this.cached = null;
    await this.fetchImpl('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-rv-csrf': '1' },
    }).catch(() => undefined);
  }
}
