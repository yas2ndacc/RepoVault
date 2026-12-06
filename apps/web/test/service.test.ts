import { ROOT_PATH, fromUtf8, parseVaultJson } from '@repovault/core';
import { describe, expect, it } from 'vitest';
import {
  AlreadySetUpError,
  NoAccessError,
  detectVault,
  openRoot,
  repoNames,
  setupVault,
} from '../src/vault/service';
import { inlineKdf } from '../src/vault/kdf';
import { PASS, fakeClient, quickCreate } from './helpers';

const loc = { owner: 'octo', prefix: 'repovault' };

describe('detectVault', () => {
  it('needs-install → setup → unlock', async () => {
    const { gh, client } = fakeClient();
    gh.installed = false;
    expect(await detectVault(client, loc)).toEqual({ kind: 'needs-install' });
    gh.installed = true;
    expect(await detectVault(client, loc)).toEqual({ kind: 'setup' });
    await setupVault(client, loc, await quickCreate());
    const d = await detectVault(client, loc);
    expect(d.kind).toBe('unlock');
  });

  it('treats an index repo without vault.json as an interrupted setup', async () => {
    const { gh, client } = fakeClient();
    gh.addRepo('repovault-index', { 'README.md': 'x' });
    expect(await detectVault(client, loc)).toEqual({ kind: 'setup' });
  });

  it('honours a custom prefix', () => {
    expect(repoNames('photos').index).toBe('photos-index');
    expect(repoNames('photos').data(12)).toBe('photos-data-0012');
  });
});

describe('setupVault', () => {
  it('creates two private repos with README, vault.json and an encrypted root, and nothing in plaintext', async () => {
    const { gh, client } = fakeClient();
    const created = await quickCreate();
    const root = await setupVault(client, loc, created, () => new Date('2026-12-06T10:00:00Z'));

    expect([...gh.repos.keys()].sort()).toEqual(['repovault-data-0001', 'repovault-index']);
    expect(gh.paths('repovault-index')).toEqual(['README.md', 'manifest/root.enc', 'vault.json']);
    expect(gh.paths('repovault-data-0001')).toEqual(['README.md']);
    expect(fromUtf8(gh.file('repovault-index', 'README.md')!)).toContain(
      'end-to-end encrypted RepoVault store',
    );

    const vault = parseVaultJson(fromUtf8(gh.file('repovault-index', 'vault.json')!));
    expect(vault).toEqual(created.vault);
    const rootBytes = gh.file('repovault-index', ROOT_PATH)!;
    expect(fromUtf8(rootBytes.subarray(0, 4))).toBe('RVC1');
    expect(new TextDecoder().decode(rootBytes)).not.toContain('repovault-data-0001'); // encrypted

    expect(root.shards).toEqual([
      {
        id: '0001',
        repo: 'repovault-data-0001',
        createdAt: '2026-12-06T10:00:00.000Z',
        bytesUsed: 0,
        sealed: false,
      },
    ]);

    // a second device: unlock with the passphrase and read the same root
    const unlocked = await inlineKdf.unlock(vault, { kind: 'passphrase', value: PASS });
    expect(await openRoot(client, loc, unlocked)).toEqual(root);
    const viaRecovery = await inlineKdf.unlock(vault, {
      kind: 'recovery',
      value: created.recoveryKey,
    });
    expect(await openRoot(client, loc, viaRecovery)).toEqual(root);
  });

  it('is idempotent: a retry after a lost response succeeds without rewriting', async () => {
    const { gh, client } = fakeClient();
    const created = await quickCreate();
    const first = await setupVault(client, loc, created);
    const commitsBefore = gh.log.filter((r) => r.method === 'PATCH').length;
    expect(await setupVault(client, loc, created)).toEqual(first);
    // only the data-repo README commit is repeated; the index is left alone
    expect(gh.log.filter((r) => r.method === 'PATCH').length).toBe(commitsBefore + 1);
  });

  it('resumes when the repos already exist from an interrupted attempt', async () => {
    const { gh, client } = fakeClient();
    gh.addRepo('repovault-index', { 'README.md': '# repovault-index' });
    await setupVault(client, loc, await quickCreate());
    expect(gh.paths('repovault-index')).toContain('vault.json');
  });

  it('refuses to overwrite a vault created by another device', async () => {
    const { client } = fakeClient();
    await setupVault(client, loc, await quickCreate());
    await expect(
      setupVault(client, loc, await quickCreate('another passphrase entirely')),
    ).rejects.toBeInstanceOf(AlreadySetUpError);
  });

  it('reports a repo that exists but is invisible to the installation', async () => {
    const { gh, client } = fakeClient();
    gh.hidden.add('repovault-index');
    await expect(setupVault(client, loc, await quickCreate())).rejects.toBeInstanceOf(
      NoAccessError,
    );
  });

  it('openRoot fails clearly when the manifest is missing', async () => {
    const { gh, client } = fakeClient();
    gh.addRepo('repovault-index');
    const created = await quickCreate();
    await expect(openRoot(client, loc, created.unlocked)).rejects.toThrow(/root.enc is missing/);
  });
});
