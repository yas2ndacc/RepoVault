import { utf8 } from '@repovault/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { CONTENT_CREATION_BUDGET, GitHubClient, GitHubError, RepoExistsError } from '../src/index';
import { FakeGitHub } from '../testing/fake-github';

let gh: FakeGitHub;
let refreshes: number;
let client: GitHubClient;

beforeEach(() => {
  gh = new FakeGitHub('octo');
  refreshes = 0;
  client = new GitHubClient({
    fetch: gh.fetch,
    resilience: false,
    token: {
      get: async () => 'ghu_test',
      refresh: async () => {
        refreshes++;
        gh.validTokens.add('ghu_fresh');
        return 'ghu_fresh';
      },
    },
  });
});

describe('repos', () => {
  it('creates private auto-initialised repos and reads them back', async () => {
    expect(await client.getRepo('octo', 'repovault-index')).toBeNull();
    const repo = await client.createRepo('repovault-index', 'RepoVault encrypted index');
    expect(repo).toMatchObject({ name: 'repovault-index', private: true });
    expect(await client.getRepo('octo', 'repovault-index')).toMatchObject({
      full_name: 'octo/repovault-index',
    });
    expect(gh.paths('repovault-index')).toEqual(['README.md']);
  });

  it('reports a name clash, including repos the installation cannot see', async () => {
    gh.hidden.add('repovault-index');
    expect(await client.getRepo('octo', 'repovault-index')).toBeNull();
    await expect(client.createRepo('repovault-index', 'x')).rejects.toBeInstanceOf(RepoExistsError);
  });

  it('wraps unexpected failures', async () => {
    gh.intercept = () =>
      new Response('{"message":"boom"}', {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    await expect(client.getRepo('octo', 'x')).rejects.toBeInstanceOf(GitHubError);
    await expect(client.createRepo('x', 'x')).rejects.toBeInstanceOf(GitHubError);
    await expect(client.readFile('octo', 'x', 'a')).rejects.toBeInstanceOf(GitHubError);
  });
});

describe('files', () => {
  beforeEach(() => gh.addRepo('repovault-index', { 'README.md': 'hi' }));

  it('commits several files atomically and reads raw bytes back', async () => {
    const bin = new Uint8Array([0, 255, 1, 2, 128]);
    await client.commitFiles(
      'octo',
      'repovault-index',
      [
        { path: 'vault.json', content: utf8('{"format":"repovault"}') },
        { path: 'manifest/root.enc', content: bin },
      ],
      'rv: init',
    );
    expect(gh.paths('repovault-index')).toEqual(['README.md', 'manifest/root.enc', 'vault.json']);
    expect(await client.readFile('octo', 'repovault-index', 'manifest/root.enc')).toEqual(bin);
    expect(
      new TextDecoder().decode((await client.readFile('octo', 'repovault-index', 'vault.json'))!),
    ).toBe('{"format":"repovault"}');
    expect(await client.readFile('octo', 'repovault-index', 'missing')).toBeNull();
  });

  it('rebases onto a concurrent commit (non-fast-forward → retry) without losing either write', async () => {
    let raced = false;
    gh.beforeRefUpdate = () => {
      if (!raced) {
        raced = true;
        gh.pushExternal('repovault-index', 'other.txt', 'from another device');
      }
    };
    await client.commitFiles(
      'octo',
      'repovault-index',
      [{ path: 'mine.txt', content: utf8('mine') }],
      'rv: add 1 objects',
    );
    expect(gh.paths('repovault-index')).toEqual(['README.md', 'mine.txt', 'other.txt']);
    expect(gh.log.filter((r) => r.method === 'PATCH').map((r) => r.status)).toEqual([422, 200]);
  });

  it('gives up after maxAttempts conflicts', async () => {
    gh.beforeRefUpdate = () => gh.pushExternal('repovault-index', `x${Math.random()}`, 'y');
    await expect(
      client.commitFiles('octo', 'repovault-index', [{ path: 'a', content: utf8('a') }], 'm', {
        maxAttempts: 2,
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('waits for the ref of a just-created repo', async () => {
    const empty = gh.addRepo('fresh');
    const head = empty.head;
    empty.head = null;
    setTimeout(() => {
      empty.head = head;
    }, 50);
    await expect(client.headCommit('octo', 'fresh')).resolves.toBe(head);
  });
});

describe('auth', () => {
  it('refreshes the token once on 401 and retries the request', async () => {
    gh.addRepo('r');
    gh.validTokens = new Set(); // current token was invalidated by a refresh elsewhere
    expect(await client.getRepo('octo', 'r')).toMatchObject({ name: 'r' });
    expect(refreshes).toBe(1);
    expect(await client.getRepo('octo', 'r')).toMatchObject({ name: 'r' });
    expect(refreshes).toBe(1); // new token is cached
  });

  it('propagates sign-out from the token provider', async () => {
    const c = new GitHubClient({
      fetch: gh.fetch,
      resilience: false,
      token: {
        get: async () => 'ghu_dead',
        refresh: async () => {
          throw new Error('signed out');
        },
      },
    });
    await expect(c.getRepo('octo', 'r')).rejects.toThrow('signed out');
  });

  it('keeps the content budget under GitHub limits (80/min, 500/h)', () => {
    expect(CONTENT_CREATION_BUDGET.perMinute).toBeLessThan(80);
    expect(CONTENT_CREATION_BUDGET.perHour).toBeLessThan(500);
  });
});

describe('blobs and tree edits', () => {
  beforeEach(() => gh.addRepo('data', { 'README.md': 'hi' }));

  it('uploads and reads raw blobs by SHA, and deletes paths', async () => {
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const sha = await client.createBlob('octo', 'data', bytes);
    expect(await client.getBlob('octo', 'data', sha)).toEqual(bytes);
    await expect(client.getBlob('octo', 'data', 'deadbeef')).rejects.toBeInstanceOf(GitHubError);
    await client.commitTree('octo', 'data', async () => ({
      changes: [{ path: 'c/ab/x', sha }],
      message: 'add',
    }));
    expect(gh.paths('data')).toEqual(['README.md', 'c/ab/x']);
    await client.commitTree('octo', 'data', async () => ({
      changes: [{ path: 'c/ab/x', sha: null }],
      message: 'rm',
    }));
    expect(gh.paths('data')).toEqual(['README.md']);
  });

  it('commitTree rebuilds from the new head after a conflict, reading files at that head', async () => {
    gh.pushExternal('data', 'counter', '1');
    let raced = false;
    gh.beforeRefUpdate = () => {
      if (!raced) {
        raced = true;
        gh.pushExternal('data', 'counter', '5');
      }
    };
    const seen: string[] = [];
    await client.commitTree('octo', 'data', async (ctx) => {
      const n = Number(new TextDecoder().decode((await ctx.read('counter'))!));
      seen.push(String(n));
      const sha = await client.createBlob('octo', 'data', utf8(String(n + 1)));
      return { changes: [{ path: 'counter', sha }], message: 'inc' };
    });
    expect(seen).toEqual(['1', '5']);
    expect(new TextDecoder().decode(gh.file('data', 'counter'))).toBe('6');
  });

  it('counts writes against the shared budget', async () => {
    const before = client.budget.stats().lastMinute;
    await client.createBlob('octo', 'data', utf8('x'));
    await client.getRepo('octo', 'data');
    expect(client.budget.stats().lastMinute).toBe(before + 1);
  });
});

describe('tree listing and history squash', () => {
  it('lists the head tree and squashes history to one commit with the same tree', async () => {
    const { FakeGitHub } = await import('../testing/fake-github');
    const { GitHubClient, RateBudget } = await import('../src');
    const gh = new FakeGitHub();
    gh.addRepo('data');
    const c = new GitHubClient({
      fetch: gh.fetch,
      resilience: false,
      budget: new RateBudget(1e9, 1e9),
      token: { get: async () => 'ghu_test', refresh: async () => 'ghu_test' },
    });
    await c.commitFiles(
      gh.login,
      'data',
      [{ path: 'c/aa/x', content: new Uint8Array([1]) }],
      'one',
    );
    await c.commitFiles(
      gh.login,
      'data',
      [{ path: 'c/bb/y', content: new Uint8Array([2]) }],
      'two',
    );
    const before = gh.commitCount('data');
    expect((await c.listTree(gh.login, 'data')).map((e) => e.path).sort()).toEqual(
      gh.paths('data'),
    );
    await c.squashHistory(gh.login, 'data', 'rv: reclaim');
    expect(gh.commitCount('data')).toBe(1);
    expect(before).toBeGreaterThan(1);
    expect(gh.paths('data')).toContain('c/bb/y');
    gh.beforeRefUpdate = null;
    // a concurrent writer between reading and the force push → refuse
    const orig = gh.fetch;
    let n = 0;
    (gh as unknown as { fetch: typeof fetch }).fetch = orig;
    const c2 = new GitHubClient({
      fetch: async (i, init) => {
        const r = await orig(i, init);
        if (String(i).includes('/git/commits') && (init?.method ?? 'GET') === 'POST' && n++ === 0)
          gh.pushExternal('data', 'late', 'x');
        return r;
      },
      resilience: false,
      budget: new RateBudget(1e9, 1e9),
      token: { get: async () => 'ghu_test', refresh: async () => 'ghu_test' },
    });
    await expect(c2.squashHistory(gh.login, 'data', 'x')).rejects.toThrow(/changed during reclaim/);
  });
});
