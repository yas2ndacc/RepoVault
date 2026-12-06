/** Worker bindings. Secrets are set with `wrangler secret put` (prod) or `.dev.vars` (local). */
export interface Env {
  ASSETS: Fetcher;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  /** 32 random bytes, base64. Encrypts the session cookie (AES-GCM). */
  SESSION_COOKIE_KEY: string;
  /** e.g. https://repovault.<account>.workers.dev — used for Origin checks and redirects. */
  APP_ORIGIN: string;
}
