import { WrongKeyError } from '@repovault/core';
import { describe, expect, it } from 'vitest';
import { Session } from '../src/lib/session';
import { type Deps, createAppStore } from '../src/store';
import { MemoryBlobCache, MemoryJobStore } from '../src/vault/cache';
import { encryptChunk, sha256File } from '../src/vault/media';
import { PASS, fakeClient, testKdf } from './helpers';

function setup(sessionStatus = 200) {
  const { gh, client } = fakeClient();
  const fetchImpl = (async () =>
    new Response(
      JSON.stringify({
        access_token: 'ghu_test',
        expires_at: Date.now() + 3_600_000,
        login: 'octo',
        avatar_url: '',
      }),
      { status: sessionStatus },
    )) as typeof fetch;
  const store = createAppStore(testDeps(new Session(fetchImpl), client));
  return { gh, store };
}

describe('app store', () => {
  it('signed-out when the Worker has no session', async () => {
    const { store } = setup(401);
    await store.getState().init();
    expect(store.getState().phase).toBe('signed-out');
  });

  it('full lifecycle: setup → unlocked → lock → wrong passphrase → unlock → logout', async () => {
    const { store } = setup();
    await store.getState().init();
    expect(store.getState().phase).toBe('setup');
    expect(store.getState().user?.login).toBe('octo');

    const created = await testKdf.create(PASS);
    await store.getState().completeSetup(created);
    expect(store.getState().phase).toBe('unlocked');
    expect(store.getState().lib?.manifest.getRoot().shards).toHaveLength(1);

    store.getState().lock();
    expect(store.getState()).toMatchObject({ phase: 'locked', lib: null });

    await expect(
      store.getState().unlock({ kind: 'passphrase', value: 'wrong' }),
    ).rejects.toBeInstanceOf(WrongKeyError);
    expect(store.getState().phase).toBe('locked');

    await store.getState().unlock({ kind: 'passphrase', value: PASS });
    expect(store.getState().phase).toBe('unlocked');

    await store.getState().logout();
    expect(store.getState()).toMatchObject({
      phase: 'signed-out',
      lib: null,
      user: null,
      vault: null,
    });
  });

  it('a fresh init on another device lands on the unlock screen', async () => {
    const { gh, store } = setup();
    await store.getState().init();
    await store.getState().completeSetup(await testKdf.create(PASS));
    const other = createAppStore(
      testDeps(
        new Session(
          (async () =>
            new Response(
              JSON.stringify({
                access_token: 'ghu_test',
                expires_at: Date.now() + 3_600_000,
                login: 'octo',
                avatar_url: '',
              }),
            )) as typeof fetch,
        ),
        fakeClientFrom(gh),
      ),
    );
    await other.getState().init();
    expect(other.getState().phase).toBe('locked');
    await other.getState().unlock({ kind: 'passphrase', value: PASS });
    expect(other.getState().phase).toBe('unlocked');
  });

  it('moves to needs-install and no-access phases', async () => {
    const a = setup();
    a.gh.installed = false;
    await a.store.getState().init();
    expect(a.store.getState().phase).toBe('needs-install');

    const b = setup();
    b.gh.hidden.add('repovault-index');
    await b.store.getState().init();
    expect(b.store.getState().phase).toBe('setup');
    await expect(b.store.getState().completeSetup(await testKdf.create(PASS))).rejects.toThrow();
    expect(b.store.getState()).toMatchObject({
      phase: 'no-access',
      noAccessRepo: 'repovault-index',
    });
  });
});

import { GitHubClient } from '@repovault/github';
import type { FakeGitHub } from '@repovault/github/testing';
function fakeClientFrom(gh: FakeGitHub) {
  return new GitHubClient({
    fetch: gh.fetch,
    resilience: false,
    token: { get: async () => 'ghu_test', refresh: async () => 'ghu_test' },
  });
}

function testDeps(session: Session, gh: GitHubClient): Deps {
  const mem = new MemoryBlobCache();
  const jobs = new MemoryJobStore();
  const storage = Object.assign(mem, {
    pending: () => jobs.pending(),
    add: (f: string[]) => jobs.add(f),
    remove: (f: string[]) => jobs.remove(f),
  });
  return {
    session,
    gh,
    kdf: testKdf,
    storage: () => storage,
    workers: () => ({ sha256: sha256File, analyze: async () => ({}), encrypt: encryptChunk }),
    events: { budgetWait: () => {} },
  };
}

describe('rekey', () => {
  it('changes the passphrase and replaces the recovery key; old secrets stop working', async () => {
    const { store, gh } = setup();
    await store.getState().init();
    const created = await testKdf.create(PASS);
    await store.getState().completeSetup(created);
    await store
      .getState()
      .rekey(
        { kind: 'passphrase', value: PASS },
        { kind: 'passphrase', newPassphrase: 'a brand new passphrase 42' },
      );
    const fresh = createAppStore(
      testDeps(
        new Session(
          (async () =>
            new Response(
              JSON.stringify({
                access_token: 'ghu_test',
                expires_at: Date.now() + 3_600_000,
                login: 'octo',
                avatar_url: '',
              }),
            )) as typeof fetch,
        ),
        fakeClientFrom(gh),
      ),
    );
    await fresh.getState().init();
    await expect(
      fresh.getState().unlock({ kind: 'passphrase', value: PASS }),
    ).rejects.toBeInstanceOf(WrongKeyError);
    await fresh.getState().unlock({ kind: 'passphrase', value: 'a brand new passphrase 42' });
    expect(fresh.getState().phase).toBe('unlocked');
    const key = await store
      .getState()
      .rekey({ kind: 'passphrase', value: 'a brand new passphrase 42' }, { kind: 'recovery' });
    expect(key).toMatch(/^[A-Z2-7]{4}([- ][A-Z2-7]{4}){12}$/);
    const again = createAppStore(
      testDeps(
        new Session(
          (async () =>
            new Response(
              JSON.stringify({
                access_token: 'ghu_test',
                expires_at: Date.now() + 3_600_000,
                login: 'octo',
                avatar_url: '',
              }),
            )) as typeof fetch,
        ),
        fakeClientFrom(gh),
      ),
    );
    await again.getState().init();
    await expect(
      again.getState().unlock({ kind: 'recovery', value: created.recoveryKey }),
    ).rejects.toBeInstanceOf(WrongKeyError);
    await again.getState().unlock({ kind: 'recovery', value: key! });
    expect(again.getState().phase).toBe('unlocked');
  });
});
