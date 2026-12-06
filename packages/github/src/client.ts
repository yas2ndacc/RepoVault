/**
 * Thin typed GitHub client for RepoVault (SPEC §6.3, §6.4).
 *
 * - Octokit core + throttling + retry. Secondary rate limits wait out `retry-after`.
 * - The token is fetched per request from a provider that keeps it in memory only. On a 401 the
 *   provider is asked once for a fresh token (refresh rotation, ADR-009), then the request is retried.
 * - Bytes travel as base64 (writes) or the raw media type (reads). Never as plaintext.
 */
import { Octokit } from '@octokit/core';
import { retry } from '@octokit/plugin-retry';
import { throttling } from '@octokit/plugin-throttling';
import { toBase64 } from '@repovault/core';
import { GITHUB_API_VERSION, GITHUB_RAW_MEDIA_TYPE } from './constants';

export type TokenProvider = {
  /** The current access token (cached in memory by the caller). */
  get(): Promise<string>;
  /** Called after a 401: return a token different from `stale`, or throw if signed out. */
  refresh(stale: string): Promise<string>;
};

export type GitHubClientOptions = {
  token: TokenProvider;
  /** Injected for tests (fake GitHub). Defaults to globalThis.fetch. */
  fetch?: typeof fetch;
  /** Disable retry/throttle waits in tests. */
  resilience?: boolean;
  /** Called when GitHub asks us to back off, so the UI can show "paused". */
  onBackoff?: (info: { retryAfterSeconds: number; kind: 'primary' | 'secondary' }) => void;
};

export type Repo = {
  name: string;
  full_name: string;
  private: boolean;
  size: number;
  default_branch: string;
};

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}

/** POST /user/repos said the name is taken. Either it exists, or the app can't see it (select-repos install). */
export class RepoExistsError extends GitHubError {
  constructor(readonly repo: string) {
    super(422, `repository ${repo} already exists`);
    this.name = 'RepoExistsError';
  }
}

export type FileWrite = { path: string; content: Uint8Array };

const RvOctokit = Octokit.plugin(throttling, retry);
type RvOctokitInstance = InstanceType<typeof RvOctokit>;

function statusOf(e: unknown): number {
  return typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number'
    ? e.status
    : 0;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : 'GitHub request failed';
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GitHubClient {
  readonly octokit: RvOctokitInstance;

  constructor(opts: GitHubClientOptions) {
    const resilient = opts.resilience ?? true;
    this.octokit = new RvOctokit({
      request: { ...(opts.fetch ? { fetch: opts.fetch } : {}) },
      headers: { 'x-github-api-version': GITHUB_API_VERSION },
      retry: { enabled: resilient },
      throttle: {
        enabled: resilient,
        onRateLimit: (retryAfter: number, _o: unknown, _k: unknown, retryCount: number) => {
          opts.onBackoff?.({ retryAfterSeconds: retryAfter, kind: 'primary' });
          return retryCount < 2;
        },
        onSecondaryRateLimit: (
          retryAfter: number,
          _o: unknown,
          _k: unknown,
          retryCount: number,
        ) => {
          opts.onBackoff?.({ retryAfterSeconds: retryAfter, kind: 'secondary' });
          return retryCount < 2;
        },
      },
    });

    let token: string | null = null;
    this.octokit.hook.wrap('request', async (request, options) => {
      token ??= await opts.token.get();
      options.headers.authorization = `Bearer ${token}`;
      try {
        return await request(options);
      } catch (e) {
        if (statusOf(e) !== 401) throw e;
        token = await opts.token.refresh(token);
        options.headers.authorization = `Bearer ${token}`;
        return request(options);
      }
    });
  }

  /** Installations of *this* app the user can access (user tokens only see their own app's). */
  async installationCount(): Promise<number> {
    const { data } = await this.octokit.request('GET /user/installations', { per_page: 1 });
    return data.total_count;
  }

  /** null if the repo doesn't exist *or* the app can't access it (GitHub returns 404 for both). */
  async getRepo(owner: string, repo: string): Promise<Repo | null> {
    try {
      const { data } = await this.octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
      return data as Repo;
    } catch (e) {
      if (statusOf(e) === 404 || statusOf(e) === 403) return null;
      throw new GitHubError(statusOf(e), messageOf(e));
    }
  }

  /** Private repo with an initial commit (so `main` exists). */
  async createRepo(name: string, description: string): Promise<Repo> {
    try {
      const { data } = await this.octokit.request('POST /user/repos', {
        name,
        description,
        private: true,
        auto_init: true,
        has_issues: false,
        has_projects: false,
        has_wiki: false,
      });
      return data as Repo;
    } catch (e) {
      if (
        statusOf(e) === 422 &&
        /already exists/i.test(JSON.stringify((e as { response?: unknown }).response ?? ''))
      ) {
        throw new RepoExistsError(name);
      }
      throw new GitHubError(statusOf(e), messageOf(e));
    }
  }

  /** Raw bytes of a file on the default branch, or null if absent. */
  async readFile(owner: string, repo: string, path: string): Promise<Uint8Array | null> {
    try {
      const res = await this.octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
        owner,
        repo,
        path,
        headers: { accept: GITHUB_RAW_MEDIA_TYPE },
        request: { parseSuccessResponseBody: false },
      });
      return new Uint8Array(
        await new Response(res.data as unknown as ReadableStream).arrayBuffer(),
      );
    } catch (e) {
      if (statusOf(e) === 404) return null;
      throw new GitHubError(statusOf(e), messageOf(e));
    }
  }

  /** Head commit of `main`. Waits briefly for a just-created (auto_init) repo. */
  async headCommit(owner: string, repo: string, branch = 'main'): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await this.octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
          owner,
          repo,
          ref: `heads/${branch}`,
        });
        return data.object.sha;
      } catch (e) {
        const s = statusOf(e);
        if ((s === 404 || s === 409) && attempt < 10) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        throw new GitHubError(s, messageOf(e));
      }
    }
  }

  /**
   * Write files in one commit with the git-data API (SPEC §6.3). Retries non-fast-forward
   * conflicts up to `maxAttempts` times, re-reading the head each time. Returns the commit SHA.
   */
  async commitFiles(
    owner: string,
    repo: string,
    files: readonly FileWrite[],
    message: string,
    opts: { maxAttempts?: number; branch?: string } = {},
  ): Promise<string> {
    const branch = opts.branch ?? 'main';
    const blobs: { path: string; sha: string }[] = [];
    for (const f of files) {
      const { data } = await this.octokit.request('POST /repos/{owner}/{repo}/git/blobs', {
        owner,
        repo,
        content: toBase64(f.content),
        encoding: 'base64',
      });
      blobs.push({ path: f.path, sha: data.sha });
    }
    const maxAttempts = opts.maxAttempts ?? 5;
    for (let attempt = 1; ; attempt++) {
      const head = await this.headCommit(owner, repo, branch);
      const { data: headCommit } = await this.octokit.request(
        'GET /repos/{owner}/{repo}/git/commits/{commit_sha}',
        {
          owner,
          repo,
          commit_sha: head,
        },
      );
      const { data: tree } = await this.octokit.request('POST /repos/{owner}/{repo}/git/trees', {
        owner,
        repo,
        base_tree: headCommit.tree.sha,
        tree: blobs.map((b) => ({
          path: b.path,
          mode: '100644' as const,
          type: 'blob' as const,
          sha: b.sha,
        })),
      });
      const { data: commit } = await this.octokit.request(
        'POST /repos/{owner}/{repo}/git/commits',
        {
          owner,
          repo,
          message,
          tree: tree.sha,
          parents: [head],
        },
      );
      try {
        await this.octokit.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
          owner,
          repo,
          ref: `heads/${branch}`,
          sha: commit.sha,
          force: false,
        });
        return commit.sha;
      } catch (e) {
        if (statusOf(e) !== 422 || attempt >= maxAttempts)
          throw new GitHubError(statusOf(e), messageOf(e));
        await sleep(Math.random() * 250 * 2 ** attempt);
      }
    }
  }
}
