/**
 * Auth BFF routes (SPEC §4.2, DECISIONS ADR-002/003/009/011). Stateless: all state lives in two
 * AES-GCM-sealed `__Host-` cookies. Tokens never appear in URLs, logs or response bodies other
 * than POST /token.
 */
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Env } from './env';
import { getUser, revokeToken, tokenRequest, type Tokens } from './github';
import { pkceChallenge, randomToken, seal, unseal } from './seal';

type C = Context<{ Bindings: Env }>;

const SESSION = 'rv_session'; // → __Host-rv_session
const OAUTH = 'rv_oauth'; // → __Host-rv_oauth
const OAUTH_TTL_S = 600;
/** Refresh when the access token has less than this left (SPEC §4.2). */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

type OAuthState = { state: string; verifier?: string; flow: 'login' | 'install'; exp: number };
export type Session = Tokens & { v: 1; login: string; uid: number; avatar: string };

function callbackUrl(env: Env): string {
  return `${env.APP_ORIGIN}/api/auth/callback`;
}

async function setOAuthCookie(c: C, value: OAuthState): Promise<void> {
  // SameSite=Lax: the cookie must come back on the top-level navigation from github.com.
  setCookie(c, OAUTH, await seal(c.env.SESSION_COOKIE_KEY, 'oauth', value), {
    prefix: 'host',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
    maxAge: OAUTH_TTL_S,
  });
}

async function setSession(c: C, s: Session): Promise<void> {
  setCookie(c, SESSION, await seal(c.env.SESSION_COOKIE_KEY, 'session', s), {
    prefix: 'host',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'Strict',
    maxAge: Math.max(0, Math.floor((s.refreshExpiresAt - Date.now()) / 1000)),
  });
}

function clearSession(c: C): void {
  deleteCookie(c, SESSION, { prefix: 'host', path: '/', secure: true });
}

async function readSession(c: C): Promise<Session | null> {
  const s = await unseal<Session>(
    c.env.SESSION_COOKIE_KEY,
    'session',
    getCookie(c, SESSION, 'host'),
  );
  return s?.v === 1 ? s : null;
}

function appRedirect(c: C, path: string): Response {
  return c.redirect(`${c.env.APP_ORIGIN}${path}`, 302);
}

/** Same-origin JSON POSTs only: a matching Origin plus a custom header (forces a CORS preflight). */
function csrfOk(c: C): boolean {
  return c.req.header('origin') === c.env.APP_ORIGIN && c.req.header('x-rv-csrf') === '1';
}

export const auth = new Hono<{ Bindings: Env }>();

auth.get('/login', async (c) => {
  const state = randomToken();
  const verifier = randomToken(48); // 64 chars, within RFC 7636's 43–128
  await setOAuthCookie(c, { state, verifier, flow: 'login', exp: Date.now() + OAUTH_TTL_S * 1000 });
  const u = new URL('https://github.com/login/oauth/authorize');
  u.searchParams.set('client_id', c.env.GITHUB_CLIENT_ID);
  u.searchParams.set('redirect_uri', callbackUrl(c.env));
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', await pkceChallenge(verifier));
  u.searchParams.set('code_challenge_method', 'S256');
  return c.redirect(u.toString(), 302);
});

/** Install the GitHub App (choose "Only select repositories"). Authorization happens in the same flow. */
auth.get('/install', async (c) => {
  if (!c.env.GITHUB_APP_SLUG)
    return c.json({ error: 'misconfigured', detail: 'GITHUB_APP_SLUG is not set' }, 500);
  const state = randomToken();
  await setOAuthCookie(c, { state, flow: 'install', exp: Date.now() + OAUTH_TTL_S * 1000 });
  const u = new URL(
    `https://github.com/apps/${encodeURIComponent(c.env.GITHUB_APP_SLUG)}/installations/new`,
  );
  u.searchParams.set('state', state);
  return c.redirect(u.toString(), 302);
});

auth.get('/callback', async (c) => {
  const q = c.req.query();
  const pending = await unseal<OAuthState>(
    c.env.SESSION_COOKIE_KEY,
    'oauth',
    getCookie(c, OAUTH, 'host'),
  );
  deleteCookie(c, OAUTH, { prefix: 'host', path: '/', secure: true });

  if (q.error) return appRedirect(c, '/?auth_error=denied');
  const stateOk = !!pending && pending.exp > Date.now() && !!q.state && q.state === pending.state;
  if (!stateOk || !q.code) {
    // An install that started on github.com (not via /install) has no state of ours. Never exchange
    // an unbound code: restart a normal authorize; the user has just consented, so it's instant.
    if (q.setup_action === 'install' || q.setup_action === 'update')
      return c.redirect('/api/auth/login', 302);
    return appRedirect(c, '/?auth_error=state');
  }

  const exchanged = await tokenRequest(c.env, {
    code: q.code,
    redirect_uri: callbackUrl(c.env),
    ...(pending.verifier ? { code_verifier: pending.verifier } : {}),
  });
  if (!exchanged.ok) return appRedirect(c, '/?auth_error=exchange');
  const user = await getUser(exchanged.tokens.accessToken);
  if (!user) return appRedirect(c, '/?auth_error=user');

  await setSession(c, {
    v: 1,
    ...exchanged.tokens,
    login: user.login,
    uid: user.id,
    avatar: user.avatar_url,
  });
  return appRedirect(c, '/app');
});

auth.post('/token', async (c) => {
  if (!csrfOk(c)) return c.json({ error: 'forbidden' }, 403);
  let s = await readSession(c);
  const now = Date.now();
  if (!s || s.refreshExpiresAt <= now) {
    clearSession(c);
    return c.json({ error: 'signed_out' }, 401);
  }
  if (s.accessExpiresAt - now < REFRESH_MARGIN_MS) {
    const r = await tokenRequest(
      c.env,
      { grant_type: 'refresh_token', refresh_token: s.refreshToken },
      now,
    );
    if (!r.ok) {
      // Refresh tokens are single-use (ADR-009). A concurrent request may already have rotated this
      // one, and the browser now holds the newer cookie: ask the client to retry once.
      if (r.error === 'bad_refresh_token') return c.json({ error: 'retry' }, 409);
      if (r.error === 'network' || r.error.startsWith('http_5'))
        return c.json({ error: 'unavailable' }, 503);
      clearSession(c);
      return c.json({ error: 'signed_out' }, 401);
    }
    s = { ...s, ...r.tokens };
    await setSession(c, s);
  }
  return c.json({
    access_token: s.accessToken,
    expires_at: s.accessExpiresAt,
    login: s.login,
    avatar_url: s.avatar,
  });
});

auth.post('/logout', async (c) => {
  if (!csrfOk(c)) return c.json({ error: 'forbidden' }, 403);
  const s = await readSession(c);
  clearSession(c);
  if (s) await revokeToken(c.env, s.accessToken);
  return c.body(null, 204);
});
