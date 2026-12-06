import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFRESH_MARGIN_MS, type Session } from '../src/auth';
import type { Env } from '../src/env';
import { app } from '../src/index';
import { seal, unseal } from '../src/seal';

const env = {
  GITHUB_CLIENT_ID: 'Iv23test',
  GITHUB_CLIENT_SECRET: 'test-secret-value',
  GITHUB_APP_SLUG: 'repovault-test',
  SESSION_COOKIE_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
  APP_ORIGIN: 'https://vault.example',
} as Env;

const ORIGIN = { origin: env.APP_ORIGIN, 'x-rv-csrf': '1' };

type Call = { url: string; init: RequestInit | undefined };
let calls: Call[];
let tokenReply: () => Response;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const freshTokens = (n = 1) => ({
  access_token: `ghu_access${n}`,
  expires_in: 28800,
  refresh_token: `ghr_refresh${n}`,
  refresh_token_expires_in: 15724800,
  token_type: 'bearer',
});

beforeEach(() => {
  calls = [];
  tokenReply = () => json(freshTokens());
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === 'https://github.com/login/oauth/access_token') return tokenReply();
    if (url === 'https://api.github.com/user')
      return json({ id: 42, login: 'octo', avatar_url: 'https://a/x.png' });
    if (url.endsWith('/token') && init?.method === 'DELETE')
      return new Response(null, { status: 204 });
    return json({}, 404);
  });
});
afterEach(() => vi.unstubAllGlobals());

/** Collect Set-Cookie headers into a Cookie header value (latest wins, Max-Age=0 deletes). */
function jar(res: Response, prev: Record<string, string> = {}): Record<string, string> {
  const out = { ...prev };
  for (const sc of res.headers.getSetCookie()) {
    const [pair] = sc.split(';');
    const i = pair!.indexOf('=');
    const name = pair!.slice(0, i);
    const value = pair!.slice(i + 1);
    if (/max-age=0/i.test(sc) || value === '') delete out[name];
    else out[name] = value;
  }
  return out;
}
const cookieHeader = (j: Record<string, string>) =>
  Object.entries(j)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

async function sessionCookie(over: Partial<Session> = {}): Promise<Record<string, string>> {
  const s: Session = {
    v: 1,
    accessToken: 'ghu_current',
    accessExpiresAt: Date.now() + 3_600_000,
    refreshToken: 'ghr_current',
    refreshExpiresAt: Date.now() + 86_400_000,
    login: 'octo',
    uid: 42,
    avatar: 'https://a/x.png',
    ...over,
  };
  return { '__Host-rv_session': await seal(env.SESSION_COOKIE_KEY, 'session', s) };
}

async function loginFlow() {
  const login = await app.request('/api/auth/login', {}, env);
  const loc = new URL(login.headers.get('location')!);
  return { login, loc, cookies: jar(login) };
}

describe('GET /api/auth/login', () => {
  it('redirects to GitHub with state + PKCE S256 and sets a Lax __Host- state cookie', async () => {
    const { login, loc, cookies } = await loginFlow();
    expect(login.status).toBe(302);
    expect(loc.origin + loc.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(loc.searchParams.get('client_id')).toBe('Iv23test');
    expect(loc.searchParams.get('redirect_uri')).toBe('https://vault.example/api/auth/callback');
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    expect(loc.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const sc = login.headers.getSetCookie()[0]!;
    expect(sc).toMatch(/^__Host-rv_oauth=/);
    expect(sc).toMatch(/HttpOnly/);
    expect(sc).toMatch(/Secure/);
    expect(sc).toMatch(/SameSite=Lax/);
    expect(sc).toMatch(/Path=\//);
    expect(cookies['__Host-rv_oauth']).toBeDefined();
    // the verifier is not visible in the cookie
    expect(login.headers.get('location')).not.toContain(cookies['__Host-rv_oauth']!);
  });
});

describe('GET /api/auth/install', () => {
  it('redirects to the app installation page with state', async () => {
    const res = await app.request('/api/auth/install', {}, env);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.pathname).toBe('/apps/repovault-test/installations/new');
    expect(loc.searchParams.get('state')).toBeTruthy();
    expect(loc.searchParams.has('code_challenge')).toBe(false);
  });

  it('fails loudly when the app slug is not configured', async () => {
    const res = await app.request('/api/auth/install', {}, { ...env, GITHUB_APP_SLUG: '' });
    expect(res.status).toBe(500);
  });
});

describe('GET /api/auth/callback', () => {
  it('exchanges the code with the PKCE verifier and sets a Strict session cookie', async () => {
    const { loc, cookies } = await loginFlow();
    const res = await app.request(
      `/api/auth/callback?code=abc&state=${loc.searchParams.get('state')}`,
      { headers: { cookie: cookieHeader(cookies) } },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://vault.example/app');
    const body = JSON.parse(String(calls[0]!.init!.body)) as Record<string, string>;
    expect(body).toMatchObject({
      client_id: 'Iv23test',
      client_secret: 'test-secret-value',
      code: 'abc',
    });
    expect(body.code_verifier).toMatch(/^[A-Za-z0-9_-]{64}$/);
    const session = res.headers.getSetCookie().find((c) => c.startsWith('__Host-rv_session='))!;
    expect(session).toMatch(/SameSite=Strict/);
    expect(session).toMatch(/HttpOnly/);
    expect(session).not.toContain('ghu_');
    expect(
      res.headers
        .getSetCookie()
        .some((c) => /^__Host-rv_oauth=;/.test(c) || /rv_oauth=.*Max-Age=0/.test(c)),
    ).toBe(true);
    // no token in the redirect URL
    expect(res.headers.get('location')).not.toMatch(/gh[ur]_/);
  });

  it('install flow: exchanges without a verifier', async () => {
    const inst = await app.request('/api/auth/install', {}, env);
    const state = new URL(inst.headers.get('location')!).searchParams.get('state');
    const res = await app.request(
      `/api/auth/callback?code=c1&state=${state}&installation_id=9&setup_action=install`,
      { headers: { cookie: cookieHeader(jar(inst)) } },
      env,
    );
    expect(res.headers.get('location')).toBe('https://vault.example/app');
    expect(JSON.parse(String(calls[0]!.init!.body))).not.toHaveProperty('code_verifier');
  });

  it('rejects a missing or mismatched state without exchanging the code', async () => {
    const { cookies } = await loginFlow();
    const bad = await app.request(
      '/api/auth/callback?code=abc&state=forged',
      { headers: { cookie: cookieHeader(cookies) } },
      env,
    );
    expect(bad.headers.get('location')).toBe('https://vault.example/?auth_error=state');
    const none = await app.request('/api/auth/callback?code=abc&state=x', {}, env);
    expect(none.headers.get('location')).toBe('https://vault.example/?auth_error=state');
    expect(calls).toHaveLength(0);
  });

  it('restarts login for an install that began on github.com (no state of ours)', async () => {
    const res = await app.request(
      '/api/auth/callback?code=abc&installation_id=1&setup_action=install',
      {},
      env,
    );
    expect(res.headers.get('location')).toBe('/api/auth/login');
    expect(calls).toHaveLength(0);
  });

  it('handles denial, failed exchange and user lookup failure', async () => {
    expect(
      (await app.request('/api/auth/callback?error=access_denied', {}, env)).headers.get(
        'location',
      ),
    ).toBe('https://vault.example/?auth_error=denied');
    let { loc, cookies } = await loginFlow();
    tokenReply = () => json({ error: 'bad_verification_code' });
    let res = await app.request(
      `/api/auth/callback?code=abc&state=${loc.searchParams.get('state')}`,
      { headers: { cookie: cookieHeader(cookies) } },
      env,
    );
    expect(res.headers.get('location')).toBe('https://vault.example/?auth_error=exchange');

    ({ loc, cookies } = await loginFlow());
    tokenReply = () => json(freshTokens());
    vi.stubGlobal('fetch', async (url: string) =>
      url.includes('access_token')
        ? json(freshTokens())
        : json({ message: 'Bad credentials' }, 401),
    );
    res = await app.request(
      `/api/auth/callback?code=abc&state=${loc.searchParams.get('state')}`,
      { headers: { cookie: cookieHeader(cookies) } },
      env,
    );
    expect(res.headers.get('location')).toBe('https://vault.example/?auth_error=user');
  });

  it('a session cookie cannot be replayed as the OAuth state cookie (purpose-bound AAD)', async () => {
    const s = await sessionCookie();
    const forged = { '__Host-rv_oauth': s['__Host-rv_session']! };
    const res = await app.request(
      '/api/auth/callback?code=abc&state=x',
      { headers: { cookie: cookieHeader(forged) } },
      env,
    );
    expect(res.headers.get('location')).toBe('https://vault.example/?auth_error=state');
  });
});

describe('POST /api/auth/token', () => {
  const post = (cookies: Record<string, string>, headers: Record<string, string> = ORIGIN) =>
    app.request(
      '/api/auth/token',
      { method: 'POST', headers: { ...headers, cookie: cookieHeader(cookies) } },
      env,
    );

  it('requires a matching Origin and the CSRF header', async () => {
    const c = await sessionCookie();
    expect((await post(c, { 'x-rv-csrf': '1' })).status).toBe(403);
    expect((await post(c, { origin: 'https://evil.example', 'x-rv-csrf': '1' })).status).toBe(403);
    expect((await post(c, { origin: env.APP_ORIGIN })).status).toBe(403);
  });

  it('returns the in-memory token without refreshing when it is fresh', async () => {
    const res = await post(await sessionCookie());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      access_token: 'ghu_current',
      login: 'octo',
      avatar_url: 'https://a/x.png',
    });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(calls).toHaveLength(0);
  });

  it('refreshes within 5 minutes of expiry and rotates the cookie', async () => {
    const res = await post(
      await sessionCookie({ accessExpiresAt: Date.now() + REFRESH_MARGIN_MS - 1000 }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { access_token: string }).access_token).toBe('ghu_access1');
    const body = JSON.parse(String(calls[0]!.init!.body)) as Record<string, string>;
    expect(body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'ghr_current' });
    const rotated = jar(res)['__Host-rv_session'];
    const s = await unseal<Session>(env.SESSION_COOKIE_KEY, 'session', rotated);
    expect(s).toMatchObject({
      accessToken: 'ghu_access1',
      refreshToken: 'ghr_refresh1',
      login: 'octo',
    });
  });

  it('asks the client to retry when the refresh token was already rotated', async () => {
    tokenReply = () => json({ error: 'bad_refresh_token' });
    const res = await post(await sessionCookie({ accessExpiresAt: 0 }));
    expect(res.status).toBe(409);
    expect(res.headers.getSetCookie()).toHaveLength(0); // keep whatever newer cookie the browser has
  });

  it('reports GitHub outages as 503 and keeps the session', async () => {
    tokenReply = () => new Response('oops', { status: 502 });
    expect((await post(await sessionCookie({ accessExpiresAt: 0 }))).status).toBe(503);
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('network');
    });
    expect((await post(await sessionCookie({ accessExpiresAt: 0 }))).status).toBe(503);
  });

  it('signs out on other refresh errors, expired refresh tokens and garbage cookies', async () => {
    tokenReply = () => json({ error: 'unauthorized' });
    expect((await post(await sessionCookie({ accessExpiresAt: 0 }))).status).toBe(401);
    expect((await post(await sessionCookie({ refreshExpiresAt: Date.now() - 1 }))).status).toBe(
      401,
    );
    expect((await post({ '__Host-rv_session': 'not-a-real-cookie!' })).status).toBe(401);
    const res = await post({});
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'signed_out' });
  });
});

describe('POST /api/auth/logout', () => {
  it('revokes the token with Basic auth and clears the cookie', async () => {
    const res = await app.request(
      '/api/auth/logout',
      { method: 'POST', headers: { ...ORIGIN, cookie: cookieHeader(await sessionCookie()) } },
      env,
    );
    expect(res.status).toBe(204);
    const call = calls.find((x) => x.url.endsWith('/applications/Iv23test/token'))!;
    expect(call.init!.method).toBe('DELETE');
    expect((call.init!.headers as Record<string, string>).authorization).toBe(
      `Basic ${btoa('Iv23test:test-secret-value')}`,
    );
    expect(JSON.parse(String(call.init!.body))).toEqual({ access_token: 'ghu_current' });
    expect(res.headers.getSetCookie().join()).toMatch(/__Host-rv_session=;/);
  });

  it('is CSRF-protected and works without a session', async () => {
    expect((await app.request('/api/auth/logout', { method: 'POST' }, env)).status).toBe(403);
    expect(
      (await app.request('/api/auth/logout', { method: 'POST', headers: ORIGIN }, env)).status,
    ).toBe(204);
    expect(calls).toHaveLength(0);
  });
});

describe('configuration guard', () => {
  it('fails closed naming (not revealing) missing settings; health stays up', async () => {
    const res = await app.request('/api/auth/login', {}, { ...env, SESSION_COOKIE_KEY: '' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'misconfigured', missing: ['SESSION_COOKIE_KEY'] });
    expect((await app.request('/api/health', {}, { ...env, APP_ORIGIN: '' })).status).toBe(200);
  });
});

describe('pasted secrets with whitespace', () => {
  it('are trimmed before use (no " Iv23…" client id or " https://…" redirect)', async () => {
    const worker = (await import('../src/index')).default;
    const padded = Object.fromEntries(
      Object.entries(env).map(([k, v]) => [k, typeof v === 'string' ? ` ${v}\n` : v]),
    );
    const res = await worker.fetch(
      new Request('http://x/api/auth/login'),
      padded as never,
      {} as never,
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.searchParams.get('client_id')).toBe(env.GITHUB_CLIENT_ID);
    expect(loc.searchParams.get('redirect_uri')).toBe(`${env.APP_ORIGIN}/api/auth/callback`);
  });
});

describe('APP_ORIGIN with a trailing slash', () => {
  it('is normalised (no "//api" redirect_uri)', async () => {
    const worker = (await import('../src/index')).default;
    const res = await worker.fetch(
      new Request('http://x/api/auth/login'),
      { ...env, APP_ORIGIN: `${env.APP_ORIGIN}/ ` } as never,
      {} as never,
    );
    expect(new URL(res.headers.get('location')!).searchParams.get('redirect_uri')).toBe(
      `${env.APP_ORIGIN}/api/auth/callback`,
    );
  });
});
