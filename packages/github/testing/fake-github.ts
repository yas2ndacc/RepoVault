/**
 * In-memory fake of the GitHub REST endpoints RepoVault uses. Tests (and the Phase 3+ e2e mock)
 * hand `fake.fetch` to GitHubClient. It models a user-token on a select-repos installation: repos
 * the app created are visible; `hidden` repos exist but return 404 (no access).
 */
import { fromBase64, toHex } from '@repovault/core';

type Commit = { tree: Map<string, string>; parents: string[]; message: string };
type FakeRepo = {
  name: string;
  private: boolean;
  blobs: Map<string, Uint8Array>;
  commits: Map<string, Commit>;
  head: string | null;
};

export type FakeRequest = { method: string; path: string; status: number };

let counter = 0;
const newSha = (prefix: string) =>
  toHex(new TextEncoder().encode(`${prefix}${++counter}`))
    .padEnd(40, '0')
    .slice(0, 40);

export class FakeGitHub {
  readonly login: string;
  readonly repos = new Map<string, FakeRepo>();
  /** Repos that exist on the account but the installation can't see. */
  readonly hidden = new Set<string>();
  readonly log: FakeRequest[] = [];
  /** Tokens GitHub currently accepts. */
  validTokens = new Set<string>(['ghu_test']);
  /** Whether the app is installed on the account. */
  installed = true;
  /** Runs before each PATCH ref: lets a test simulate another writer winning the race. */
  beforeRefUpdate: ((repo: FakeRepo) => void) | null = null;
  /** Inject failures: return a Response to short-circuit a request. */
  intercept: ((method: string, path: string) => Response | null) | null = null;

  constructor(login = 'octo') {
    this.login = login;
  }

  /** Bytes of `path` at the head of `repo`, or undefined. */
  file(repo: string, path: string): Uint8Array | undefined {
    const r = this.repos.get(repo);
    if (!r?.head) return undefined;
    const sha = r.commits.get(r.head)?.tree.get(path);
    return sha ? r.blobs.get(sha) : undefined;
  }

  private fileAt(repo: FakeRepo, commit: string, path: string): Uint8Array | undefined {
    const sha = repo.commits.get(commit)?.tree.get(path);
    return sha ? repo.blobs.get(sha) : undefined;
  }

  /** Number of commits reachable from head (for asserting batching). */
  commitCount(repo: string): number {
    const r = this.repos.get(repo);
    let n = 0;
    for (let c = r?.head ?? null; c; c = r?.commits.get(c)?.parents[0] ?? null) n++;
    return n;
  }

  paths(repo: string): string[] {
    const r = this.repos.get(repo);
    return r?.head ? [...(r.commits.get(r.head)?.tree.keys() ?? [])].sort() : [];
  }

  addRepo(name: string, files: Record<string, string | Uint8Array> = {}): FakeRepo {
    const repo: FakeRepo = {
      name,
      private: true,
      blobs: new Map(),
      commits: new Map(),
      head: null,
    };
    const tree = new Map<string, string>();
    for (const [path, content] of Object.entries(files)) {
      const sha = newSha('blob');
      repo.blobs.set(
        sha,
        typeof content === 'string' ? new TextEncoder().encode(content) : content,
      );
      tree.set(path, sha);
    }
    const c = newSha('commit');
    repo.commits.set(c, { tree, parents: [], message: 'Initial commit' });
    repo.head = c;
    this.repos.set(name, repo);
    return repo;
  }

  /** Simulate another device committing to `repo`. */
  pushExternal(repo: string, path: string, content: string): void {
    const r = this.repos.get(repo);
    if (!r?.head) throw new Error('no repo');
    const base = r.commits.get(r.head)!;
    const sha = newSha('blob');
    r.blobs.set(sha, new TextEncoder().encode(content));
    const tree = new Map(base.tree).set(path, sha);
    const c = newSha('commit');
    r.commits.set(c, { tree, parents: [r.head], message: 'external' });
    r.head = c;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    const res = await this.handle(req, path);
    this.log.push({ method: req.method, path, status: res.status });
    return res;
  };

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }

  private notFound(): Response {
    return this.json({ message: 'Not Found' }, 404);
  }

  private async handle(req: Request, path: string): Promise<Response> {
    const injected = this.intercept?.(req.method, path);
    if (injected) return injected;
    const auth = req.headers.get('authorization') ?? '';
    if (!this.validTokens.has(auth.replace(/^Bearer /, '')))
      return this.json({ message: 'Bad credentials' }, 401);

    const body =
      req.method === 'GET' ? {} : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
    let m: RegExpExecArray | null;

    if (req.method === 'GET' && path === '/user/installations') {
      return this.json({ total_count: this.installed ? 1 : 0, installations: [] });
    }

    if (req.method === 'POST' && path === '/user/repos') {
      if (!this.installed)
        return this.json({ message: 'Resource not accessible by integration' }, 403);
      const name = String(body.name);
      if (this.repos.has(name) || this.hidden.has(name)) {
        return this.json(
          {
            message: 'Repository creation failed.',
            errors: [
              {
                resource: 'Repository',
                code: 'custom',
                field: 'name',
                message: 'name already exists on this account',
              },
            ],
          },
          422,
        );
      }
      this.addRepo(name, body.auto_init ? { 'README.md': `# ${name}\n` } : {});
      return this.json(this.repoJson(name), 201);
    }

    if (!(m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path))) return this.notFound();
    const [, owner, name, rest = ''] = m;
    const repo = owner === this.login ? this.repos.get(name!) : undefined;
    if (!repo || this.hidden.has(name!)) return this.notFound();

    if (req.method === 'GET' && rest === '') return this.json(this.repoJson(name!));

    if (req.method === 'GET' && (m = /^\/contents\/(.+)$/.exec(rest))) {
      const ref = new URL(req.url).searchParams.get('ref');
      const bytes = ref ? this.fileAt(repo, ref, m[1]!) : this.file(name!, m[1]!);
      if (!bytes) return this.notFound();
      return new Response(new Uint8Array(bytes), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    }

    if (req.method === 'GET' && (m = /^\/git\/blobs\/([0-9a-f]+)$/.exec(rest))) {
      const bytes = repo.blobs.get(m[1]!);
      if (!bytes) return this.notFound();
      return new Response(new Uint8Array(bytes), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    }

    if (req.method === 'POST' && rest === '/git/blobs') {
      const sha = newSha('blob');
      repo.blobs.set(sha, fromBase64(String(body.content)));
      return this.json({ sha }, 201);
    }

    if (req.method === 'GET' && (m = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) {
      if (!repo.head) return this.json({ message: 'Git Repository is empty.' }, 409);
      return this.json({ ref: `refs/heads/${m[1]}`, object: { sha: repo.head, type: 'commit' } });
    }

    if (req.method === 'GET' && (m = /^\/git\/commits\/([0-9a-f]+)$/.exec(rest))) {
      return repo.commits.has(m[1]!)
        ? this.json({ sha: m[1], tree: { sha: `tree-of-${m[1]}` } })
        : this.notFound();
    }

    if (req.method === 'GET' && (m = /^\/git\/trees\/tree-of-([0-9a-z-]+)$/.exec(rest))) {
      const c = repo.commits.get(m[1]!);
      if (!c) return this.notFound();
      return this.json({
        sha: `tree-of-${m[1]}`,
        truncated: false,
        tree: [...c.tree].map(([p, sha]) => ({ path: p, sha, type: 'blob', mode: '100644' })),
      });
    }

    if (req.method === 'POST' && rest === '/git/trees') {
      const baseCommit = String(body.base_tree ?? '').replace(/^tree-of-/, '');
      const tree = new Map(repo.commits.get(baseCommit)?.tree ?? []);
      for (const e of body.tree as { path: string; sha: string | null }[]) {
        if (e.sha === null) tree.delete(e.path);
        else tree.set(e.path, e.sha);
      }
      const sha = newSha('tree');
      this.trees.set(sha, tree);
      return this.json({ sha }, 201);
    }

    if (req.method === 'POST' && rest === '/git/commits') {
      const treeSha = String(body.tree);
      const tree = treeSha.startsWith('tree-of-')
        ? repo.commits.get(treeSha.slice(8))?.tree
        : this.trees.get(treeSha);
      if (!tree) return this.json({ message: 'tree not found' }, 422);
      const sha = newSha('commit');
      repo.commits.set(sha, {
        tree,
        parents: body.parents as string[],
        message: String(body.message),
      });
      return this.json({ sha }, 201);
    }

    if (req.method === 'PATCH' && /^\/git\/refs\/heads\//.test(rest)) {
      this.beforeRefUpdate?.(repo);
      const target = repo.commits.get(String(body.sha));
      if (!target) return this.json({ message: 'Object does not exist' }, 422);
      if (!body.force && repo.head && !target.parents.includes(repo.head)) {
        return this.json({ message: 'Update is not a fast forward' }, 422);
      }
      repo.head = String(body.sha);
      return this.json({ object: { sha: repo.head } });
    }

    return this.notFound();
  }

  private readonly trees = new Map<string, Map<string, string>>();

  private repoJson(name: string) {
    return {
      name,
      full_name: `${this.login}/${name}`,
      private: true,
      size: 0,
      default_branch: 'main',
    };
  }
}
