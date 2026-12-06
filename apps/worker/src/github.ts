/** Server-side GitHub calls: OAuth token endpoint, current user, token revocation (ADR-003). */
import type { Env } from './env';

const UA = 'RepoVault-Auth';

export type Tokens = {
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string;
  refreshExpiresAt: number;
};

export type TokenResult = { ok: true; tokens: Tokens } | { ok: false; error: string };

type RawTokenResponse = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
};

export async function tokenRequest(
  env: Env,
  body: Record<string, string>,
  now = Date.now(),
): Promise<TokenResult> {
  let res: Response;
  try {
    res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': UA },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        ...body,
      }),
    });
  } catch {
    return { ok: false, error: 'network' };
  }
  if (!res.ok) return { ok: false, error: `http_${res.status}` };
  const j = (await res.json().catch(() => ({}))) as RawTokenResponse;
  if (!j.access_token || !j.refresh_token || !j.expires_in || !j.refresh_token_expires_in) {
    // Expiring user tokens must be ON for the app (SETUP §2); without them there's no refresh token.
    return { ok: false, error: j.error ?? 'invalid_token_response' };
  }
  // Lifetimes come from the response, never hardcoded (ADR-009: docs said 184 d, GitHub sent 182 d).
  return {
    ok: true,
    tokens: {
      accessToken: j.access_token,
      accessExpiresAt: now + j.expires_in * 1000,
      refreshToken: j.refresh_token,
      refreshExpiresAt: now + j.refresh_token_expires_in * 1000,
    },
  };
}

export type GitHubUser = { id: number; login: string; avatar_url: string };

export async function getUser(accessToken: string): Promise<GitHubUser | null> {
  const res = await fetch('https://api.github.com/user', {
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': UA,
    },
  }).catch(() => null);
  if (!res?.ok) return null;
  const u = (await res.json()) as Partial<GitHubUser>;
  return typeof u.login === 'string' && typeof u.id === 'number'
    ? { id: u.id, login: u.login, avatar_url: String(u.avatar_url ?? '') }
    : null;
}

/** Best effort. Logout must succeed locally even if GitHub is unreachable. */
export async function revokeToken(env: Env, accessToken: string): Promise<boolean> {
  const res = await fetch(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/token`, {
    method: 'DELETE',
    headers: {
      authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': UA,
    },
    body: JSON.stringify({ access_token: accessToken }),
  }).catch(() => null);
  return res?.status === 204;
}
