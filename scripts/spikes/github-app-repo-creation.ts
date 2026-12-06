/**
 * Phase 0 auth spike (SPEC §4.1 / §12 Phase 0 item 1).
 *
 * Proves, with a real GitHub App and a test account, that:
 *   1. The app can be installed with "Only select repositories" (and whether zero repos is allowed).
 *   2. The *user access token* can call POST /user/repos (private, auto_init) via the
 *      "Repository creation" permission.
 *   3. The same token can immediately write blobs, trees, commits and refs to the new repo,
 *      without the user re-configuring the installation.
 * It also records facts Phase 2 depends on:
 *   - whether `state` survives the install+authorize redirect, and whether PKCE (S256) works,
 *   - CORS-relevant raw blob reads, token lifetimes, refresh-token rotation, and revocation.
 *
 * Usage (after following docs/SETUP.md §2 and filling apps/worker/.dev.vars):
 *   pnpm spike:github-app -- --flow install   --app-slug <your-app-slug>
 *   pnpm spike:github-app -- --flow authorize
 *
 * Callback URL registered on the app must include http://localhost:8787/api/auth/callback.
 * Tokens are NEVER printed or written to disk. The report goes to scripts/spikes/out/ (gitignored).
 * The spike creates one private repo named repovault-spike-<timestamp>; delete it afterwards
 * (the app intentionally lacks permission to delete repos).
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';

const API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const PORT = 8787;
const REDIRECT_URI = `http://localhost:${PORT}/api/auth/callback`;

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
const facts: Record<string, unknown> = {};

function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function loadDevVars(): Record<string, string> {
  const vars: Record<string, string> = {};
  try {
    const text = readFileSync(new URL('../../apps/worker/.dev.vars', import.meta.url), 'utf8');
    for (const line of text.split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m?.[1] && m[2] !== undefined) vars[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch {
    // fall through to process.env
  }
  return vars;
}

// `pnpm run x -- --flag` forwards the literal `--`; drop it so parseArgs sees only options.
const argv = process.argv.slice(2).filter((a, i) => !(i === 0 && a === '--'));
const { values: args } = parseArgs({
  args: argv,
  options: {
    flow: { type: 'string', default: 'install' },
    'app-slug': { type: 'string' },
  },
});
// Accept a bare slug or any GitHub App URL (…/apps/<slug> or …/settings/apps/<slug>).
if (args['app-slug']) {
  args['app-slug'] = args['app-slug'].replace(/\/+$/, '').split('/').pop() ?? '';
}

const devVars = loadDevVars();
const CLIENT_ID = process.env.GITHUB_CLIENT_ID ?? devVars.GITHUB_CLIENT_ID;
const CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET ?? devVars.GITHUB_CLIENT_SECRET;
if (!CLIENT_ID || !CLIENT_SECRET || CLIENT_ID.includes('replace_me')) {
  console.error('Missing GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET (apps/worker/.dev.vars or env).');
  process.exit(2);
}
if (args.flow !== 'install' && args.flow !== 'authorize') {
  console.error('--flow must be "install" or "authorize"');
  process.exit(2);
}
if (args.flow === 'install' && !args['app-slug']) {
  console.error('--flow install requires --app-slug <slug> (from https://github.com/apps/<slug>)');
  process.exit(2);
}

const state = b64url(randomBytes(32));
const verifier = b64url(randomBytes(32)); // 43 chars
const challenge = b64url(createHash('sha256').update(verifier).digest()); // 43 chars

function authUrl(): string {
  if (args.flow === 'install') {
    // Install + "Request user authorization during installation". GitHub documents a `state`
    // query param on the install URL; PKCE params are passed too to observe whether they apply.
    const u = new URL(`https://github.com/apps/${args['app-slug']}/installations/new`);
    u.searchParams.set('state', state);
    return u.toString();
  }
  const u = new URL('https://github.com/login/oauth/authorize');
  u.searchParams.set('client_id', CLIENT_ID as string);
  u.searchParams.set('redirect_uri', REDIRECT_URI);
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

function waitForCallback(): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', REDIRECT_URI);
      if (url.pathname !== '/api/auth/callback') {
        res.writeHead(404).end();
        return;
      }
      res
        .writeHead(200, { 'content-type': 'text/plain' })
        .end('Spike: callback received. You can close this tab.');
      server.close();
      resolve(url.searchParams);
    });
    server.on('error', reject);
    server.listen(PORT, 'localhost');
  });
}

type TokenResponse = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  token_type?: string;
  error?: string;
  error_description?: string;
};

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...body }),
  });
  return (await res.json()) as TokenResponse;
}

async function gh(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  accept = 'application/vnd.github+json',
): Promise<{ status: number; json: unknown; raw: ArrayBuffer | null }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept,
      'x-github-api-version': API_VERSION,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (accept.includes('raw'))
    return { status: res.status, json: null, raw: await res.arrayBuffer() };
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json, raw: null };
}

// JSON field access on untyped API responses. Kept narrow on purpose.
function field<T>(obj: unknown, key: string): T | undefined {
  return obj && typeof obj === 'object' ? ((obj as Record<string, unknown>)[key] as T) : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  console.log(
    `\nFlow: ${args.flow}. Open this URL in a browser signed in as the TEST account:\n\n  ${authUrl()}\n`,
  );
  console.log(`Waiting for callback on ${REDIRECT_URI} …`);
  const cb = await waitForCallback();

  facts.callbackParams = [...cb.keys()].sort();
  facts.setupAction = cb.get('setup_action');
  facts.installationIdPresent = cb.has('installation_id');
  record(
    'state round-trips through redirect',
    cb.get('state') === state,
    `state ${cb.has('state') ? 'present' : 'ABSENT'}`,
  );
  const code = cb.get('code');
  if (!code) {
    record(
      'authorization code returned',
      false,
      'no ?code= on callback (is "Request user authorization during installation" ON?)',
    );
    return;
  }

  // Exchange. Send code_verifier only for the authorize flow (PKCE was requested there).
  const tok = await tokenRequest({
    code,
    redirect_uri: REDIRECT_URI,
    ...(args.flow === 'authorize' ? { code_verifier: verifier } : {}),
  });
  if (!tok.access_token) {
    record('code exchange', false, `${tok.error}: ${tok.error_description}`);
    return;
  }
  record(
    'code exchange',
    true,
    `token prefix ${tok.access_token.slice(0, 4)}…, type ${tok.token_type}`,
  );
  if (args.flow === 'authorize') {
    // Negative PKCE check is not possible after the code is consumed; we record that it succeeded with a verifier.
    facts.pkceS256Accepted = true;
  }
  facts.expiresIn = tok.expires_in;
  facts.refreshTokenExpiresIn = tok.refresh_token_expires_in;
  record('expiring user token (8h)', tok.expires_in === 28800, `expires_in=${tok.expires_in}`);
  record(
    // Docs say 15897600 (184 d); observed 15724800 (182 d) on 2026-12-06. Accept ~6 months.
    'refresh token (~6 months)',
    (tok.refresh_token_expires_in ?? 0) >= 175 * 86400,
    `refresh_token_expires_in=${tok.refresh_token_expires_in}`,
  );

  let token = tok.access_token;
  const user = await gh(token, 'GET', '/user');
  const login = field<string>(user.json, 'login');
  record('GET /user', user.status === 200 && !!login, `status ${user.status}`);
  if (!login) return;

  // Installation + selected repos.
  const inst = await gh(token, 'GET', '/user/installations');
  const installations = field<unknown[]>(inst.json, 'installations') ?? [];
  const mine =
    installations.find((i) => field<string>(i, 'client_id') === CLIENT_ID) ?? installations[0];
  const installationId = field<number>(mine, 'id');
  facts.repositorySelection = field<string>(mine, 'repository_selection');
  facts.appPermissions = field<Record<string, string>>(mine, 'permissions');
  record(
    'installation visible to user token',
    !!installationId,
    `selection=${String(facts.repositorySelection)}`,
  );

  const listRepos = async () => {
    if (!installationId) return [] as string[];
    const r = await gh(
      token,
      'GET',
      `/user/installations/${installationId}/repositories?per_page=100`,
    );
    return (field<unknown[]>(r.json, 'repositories') ?? []).map(
      (x) => field<string>(x, 'full_name') ?? '?',
    );
  };
  const before = await listRepos();
  facts.selectedReposBefore = before.length;
  console.log(`      installation currently has access to ${before.length} repo(s)`);

  // 2. Create a private repo with the user token.
  const name = `repovault-spike-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  const created = await gh(token, 'POST', '/user/repos', {
    name,
    private: true,
    auto_init: true,
    description: 'RepoVault auth spike — safe to delete',
  });
  const fullName = field<string>(created.json, 'full_name');
  record(
    'POST /user/repos (private, auto_init)',
    created.status === 201,
    `status ${created.status}${fullName ? ` → ${fullName}` : ` ${JSON.stringify(field(created.json, 'message'))}`}`,
  );
  record(
    'created repo is private',
    field<boolean>(created.json, 'private') === true,
    `private=${String(field(created.json, 'private'))}`,
  );
  facts.spikeRepo = fullName;
  if (!fullName) return;

  // 3. Git-data writes with the SAME token, no installation reconfiguration.
  let headSha: string | undefined;
  for (let i = 0; i < 10 && !headSha; i++) {
    const ref = await gh(token, 'GET', `/repos/${fullName}/git/ref/heads/main`);
    headSha = field<{ sha: string }>(ref.json, 'object')?.sha;
    if (!headSha) await sleep(1000);
  }
  record(
    'read ref heads/main after auto_init',
    !!headSha,
    headSha ? 'ok' : 'ref not available after 10s',
  );
  if (!headSha) return;

  const commit = await gh(token, 'GET', `/repos/${fullName}/git/commits/${headSha}`);
  const baseTree = field<{ sha: string }>(commit.json, 'tree')?.sha;

  const payload = randomBytes(1024);
  const blob = await gh(token, 'POST', `/repos/${fullName}/git/blobs`, {
    content: payload.toString('base64'),
    encoding: 'base64',
  });
  const blobSha = field<string>(blob.json, 'sha');
  record('POST git/blobs', blob.status === 201, `status ${blob.status}`);

  const path = `c/${randomBytes(1).toString('hex')}/${randomBytes(16).toString('hex')}`;
  const tree = await gh(token, 'POST', `/repos/${fullName}/git/trees`, {
    base_tree: baseTree,
    tree: [{ path, mode: '100644', type: 'blob', sha: blobSha }],
  });
  const treeSha = field<string>(tree.json, 'sha');
  record('POST git/trees', tree.status === 201, `status ${tree.status}`);

  const newCommit = await gh(token, 'POST', `/repos/${fullName}/git/commits`, {
    message: 'rv: add 1 objects',
    tree: treeSha,
    parents: [headSha],
  });
  const newCommitSha = field<string>(newCommit.json, 'sha');
  record('POST git/commits', newCommit.status === 201, `status ${newCommit.status}`);

  const upd = await gh(token, 'PATCH', `/repos/${fullName}/git/refs/heads/main`, {
    sha: newCommitSha,
    force: false,
  });
  record('PATCH git/refs/heads/main (force:false)', upd.status === 200, `status ${upd.status}`);

  const stale = await gh(token, 'PATCH', `/repos/${fullName}/git/refs/heads/main`, {
    sha: headSha,
    force: false,
  });
  facts.nonFastForwardStatus = stale.status;
  record(
    'non-fast-forward ref update rejected',
    stale.status === 422,
    `status ${stale.status} (expect 422)`,
  );

  const raw = await gh(
    token,
    'GET',
    `/repos/${fullName}/git/blobs/${blobSha}`,
    undefined,
    'application/vnd.github.raw+json',
  );
  const rawOk = raw.status === 200 && raw.raw !== null && Buffer.from(raw.raw).equals(payload);
  record('GET git/blobs raw media type returns exact bytes', rawOk, `status ${raw.status}`);

  const after = await listRepos();
  facts.selectedReposAfter = after.length;
  record(
    'created repo auto-added to installation',
    after.includes(fullName),
    `${before.length} → ${after.length} repos`,
  );

  // Refresh-token rotation.
  if (tok.refresh_token) {
    const oldAccess = token;
    const r1 = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
    });
    record(
      'refresh grant',
      !!r1.access_token,
      r1.access_token ? 'new access token issued' : `${r1.error}`,
    );
    facts.refreshIssuesNewRefreshToken =
      !!r1.refresh_token && r1.refresh_token !== tok.refresh_token;
    if (r1.access_token) token = r1.access_token;
    const reuse = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
    });
    facts.reusedRefreshTokenError = reuse.error ?? null;
    record(
      'reused refresh token rejected (rotation)',
      !reuse.access_token,
      `error=${String(reuse.error)}`,
    );
    if (reuse.access_token) token = reuse.access_token;
    const oldUse = await gh(oldAccess, 'GET', '/user');
    facts.oldAccessTokenStatusAfterRefresh = oldUse.status;
    console.log(`      old access token after refresh → HTTP ${oldUse.status}`);
  }

  // Revocation endpoint.
  const revoke = await fetch(`${API}/applications/${CLIENT_ID}/token`, {
    method: 'DELETE',
    headers: {
      authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': API_VERSION,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ access_token: token }),
  });
  record(
    'DELETE /applications/{client_id}/token',
    revoke.status === 204,
    `status ${revoke.status}`,
  );
  const afterRevoke = await gh(token, 'GET', '/user');
  record(
    'revoked token no longer works',
    afterRevoke.status === 401,
    `status ${afterRevoke.status}`,
  );

  console.log(
    `\nDelete the spike repo manually: https://github.com/${fullName}/settings (Danger Zone).`,
  );
}

main()
  .catch((err: unknown) => {
    record('spike crashed', false, err instanceof Error ? err.message : String(err));
  })
  .finally(() => {
    const outDir = new URL('./out/', import.meta.url);
    mkdirSync(outDir, { recursive: true });
    const report = { flow: args.flow, ranAt: new Date().toISOString(), checks, facts };
    const file = new URL(`spike-${args.flow}-${Date.now()}.json`, outDir);
    writeFileSync(file, JSON.stringify(report, null, 2));
    const failed = checks.filter((c) => !c.ok).length;
    console.log(
      `\n${checks.length - failed}/${checks.length} checks passed. Report: ${file.pathname}`,
    );
    process.exitCode = failed ? 1 : 0;
  });
