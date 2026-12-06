import { Hono } from 'hono';
import { auth } from './auth';
import type { Env } from './env';

/**
 * Auth BFF (SPEC §4.2): /api/auth/{login,install,callback,token,logout} plus a health check.
 *
 * This Worker never sees vault data: file bytes go browser ↔ api.github.com directly.
 */
export const app = new Hono<{ Bindings: Env }>().basePath('/api');

const REQUIRED = [
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'GITHUB_APP_SLUG',
  'SESSION_COOKIE_KEY',
  'APP_ORIGIN',
] as const;

app.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
});

// Fail closed (and say which setting, never its value) if a secret is missing in production.
app.use('/auth/*', async (c, next) => {
  const missing = REQUIRED.filter((k) => !c.env?.[k]);
  if (missing.length) {
    console.error('worker misconfigured; missing', missing.join(','));
    return c.json({ error: 'misconfigured', missing }, 500);
  }
  await next();
});

app.get('/health', (c) => c.json({ ok: true }));
app.route('/auth', auth);

app.notFound((c) => c.json({ error: 'not_found' }, 404));

app.onError((err, c) => {
  // Never echo internal errors (they could contain token material) to the client.
  console.error('worker error', err instanceof Error ? err.name : 'unknown');
  return c.json({ error: 'internal_error' }, 500);
});

export default app;
