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
import { RateBudget } from './budget';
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
  /** Content-creation budget; one per tab, shared by all clients in it. */
  budget?: RateBudget;
  /** Called when our own budget pauses a write (ms until it may proceed). */
  onBudgetWait?: (ms: number) => void;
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

/** A tree change: point `path` at blob `sha`, or delete it (`sha: null`). */
export type TreeChange = { path: string; sha: string | null };

/** What a commit builder sees: the head it builds on, and a reader for files at that head. */
export type CommitContext = { head: string; read(path: string): Promise<Uint8Array | null> };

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
  readonly budget: RateBudget;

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

    this.budget = opts.budget ?? new RateBudget();
    let token: string | null = null;
    this.octokit.hook.wrap('request', async (request, options) => {
      if (options.method !== 'GET' && options.method !== 'HEAD')
        await this.budget.acquire(opts.onBudgetWait);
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

  /** Raw bytes of a file on the default branch (or at `ref`), or null if absent. */
  async readFile(
    owner: string,
    repo: string,
    path: string,
    ref?: string,
  ): Promise<Uint8Array | null> {
    try {
      const res = await this.octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
        owner,
        repo,
        path,
        ...(ref ? { ref } : {}),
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

  /** Upload one blob (base64). Returns its SHA. Counts against the content budget. */
  async createBlob(owner: string, repo: string, content: Uint8Array): Promise<string> {
    const { data } = await this.octokit.request('POST /repos/{owner}/{repo}/git/blobs', {
      owner,
      repo,
      content: toBase64(content),
      encoding: 'base64',
    });
    return data.sha;
  }

  /** Raw bytes of a blob by SHA (≤ 100 MB, ADR-004). */
  async getBlob(owner: string, repo: string, sha: string): Promise<Uint8Array> {
    try {
      const res = await this.octokit.request('GET /repos/{owner}/{repo}/git/blobs/{file_sha}', {
        owner,
        repo,
        file_sha: sha,
        headers: { accept: GITHUB_RAW_MEDIA_TYPE },
        request: { parseSuccessResponseBody: false },
      });
      return new Uint8Array(
        await new Response(res.data as unknown as ReadableStream).arrayBuffer(),
      );
    } catch (e) {
      throw new GitHubError(statusOf(e), messageOf(e));
    }
  }

  /** Every file in the head tree (recursive). Throws if GitHub truncated the listing. */
  async listTree(
    owner: string,
    repo: string,
    branch = 'main',
  ): Promise<{ path: string; sha: string }[]> {
    const head = await this.headCommit(owner, repo, branch);
    const { data: commit } = await this.octokit.request(
      'GET /repos/{owner}/{repo}/git/commits/{commit_sha}',
      {
        owner,
        repo,
        commit_sha: head,
      },
    );
    const { data } = await this.octokit.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
      owner,
      repo,
      tree_sha: commit.tree.sha,
      recursive: 'true',
    });
    if (data.truncated)
      throw new GitHubError(413, `tree of ${repo} is too large to list in one call`);
    return data.tree
      .filter((e) => e.type === 'blob' && e.path && e.sha)
      .map((e) => ({ path: e.path ?? '', sha: e.sha ?? '' }));
  }

  /**
   * Replace the branch history with a single commit holding the current tree, so blobs only old
   * commits referenced become unreachable and GitHub can garbage-collect them ("Reclaim space").
   * Refuses (409) if another writer moved the branch meanwhile.
   */
  async squashHistory(
    owner: string,
    repo: string,
    message: string,
    branch = 'main',
  ): Promise<string> {
    const head = await this.headCommit(owner, repo, branch);
    const { data: commit } = await this.octokit.request(
      'GET /repos/{owner}/{repo}/git/commits/{commit_sha}',
      {
        owner,
        repo,
        commit_sha: head,
      },
    );
    const { data: fresh } = await this.octokit.request('POST /repos/{owner}/{repo}/git/commits', {
      owner,
      repo,
      message,
      tree: commit.tree.sha,
      parents: [],
    });
    if ((await this.headCommit(owner, repo, branch)) !== head)
      throw new GitHubError(409, `${repo} changed during reclaim; try again`);
    await this.octokit.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
      owner,
      repo,
      ref: `heads/${branch}`,
      sha: fresh.sha,
      force: true,
    });
    return fresh.sha;
  }

  /**
   * One commit built from the current head (SPEC §6.3). On a non-fast-forward (another writer won),
   * re-reads the head and calls `build` again, so callers can re-merge (manifest) or simply re-apply
   * (data paths are unique). Returns the new commit SHA.
   */
  async commitTree(
    owner: string,
    repo: string,
    build: (ctx: CommitContext) => Promise<{ changes: TreeChange[]; message: string }>,
    opts: { maxAttempts?: number; branch?: string } = {},
  ): Promise<string> {
    const branch = opts.branch ?? 'main';
    const maxAttempts = opts.maxAttempts ?? 5;
    for (let attempt = 1; ; attempt++) {
      const head = await this.headCommit(owner, repo, branch);
      const { changes, message } = await build({
        head,
        read: (path) => this.readFile(owner, repo, path, head),
      });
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
        tree: changes.map((c) => ({
          path: c.path,
          mode: '100644' as const,
          type: 'blob' as const,
          sha: c.sha,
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

  /** Write whole files in one commit (blobs uploaded once, re-applied on conflict). */
  async commitFiles(
    owner: string,
    repo: string,
    files: readonly FileWrite[],
    message: string,
    opts: { maxAttempts?: number; branch?: string } = {},
  ): Promise<string> {
    const changes: TreeChange[] = [];
    for (const f of files)
      changes.push({ path: f.path, sha: await this.createBlob(owner, repo, f.content) });
    return this.commitTree(owner, repo, async () => ({ changes, message }), opts);
  }
}
