/**
 * Vault lifecycle against GitHub (SPEC §4.3): detect, set up, open. No UI and no globals, so it's
 * tested end-to-end against the in-memory FakeGitHub.
 */
import {
  type CreatedVault,
  ROOT_PATH,
  type Root,
  type UnlockedVault,
  type VaultJson,
  CHUNK_SIZE,
  emptyRoot,
  fromUtf8,
  manifestKey,
  openManifestObject,
  parseRoot,
  parseVaultJson,
  sealManifestObject,
  utf8,
} from '@repovault/core';
import { type GitHubClient, RepoExistsError } from '@repovault/github';
import { repoReadme } from './repo-readme';

export const DEFAULT_SHARD_CAP = 800 * 1024 * 1024; // SPEC §8

export type VaultLocation = { owner: string; prefix: string };

export function repoNames(prefix: string) {
  return {
    index: `${prefix}-index`,
    data: (n: number) => `${prefix}-data-${String(n).padStart(4, '0')}`,
  };
}

export type Detected =
  { kind: 'needs-install' } | { kind: 'setup' } | { kind: 'unlock'; vault: VaultJson };

/** The repo exists on the account but the installation can't see it. */
export class NoAccessError extends Error {
  constructor(readonly repo: string) {
    super(`RepoVault can't access ${repo}`);
    this.name = 'NoAccessError';
  }
}

/** Another device finished setting up first: unlock with that vault instead. */
export class AlreadySetUpError extends Error {
  constructor(readonly vault: VaultJson) {
    super('a vault was created on another device');
    this.name = 'AlreadySetUpError';
  }
}

async function readVaultJson(gh: GitHubClient, loc: VaultLocation): Promise<VaultJson | null> {
  const bytes = await gh.readFile(loc.owner, repoNames(loc.prefix).index, 'vault.json');
  return bytes ? parseVaultJson(fromUtf8(bytes)) : null;
}

export async function detectVault(gh: GitHubClient, loc: VaultLocation): Promise<Detected> {
  if ((await gh.installationCount()) === 0) return { kind: 'needs-install' };
  const index = await gh.getRepo(loc.owner, repoNames(loc.prefix).index);
  if (!index) return { kind: 'setup' }; // missing, or invisible: setupVault tells them apart
  const vault = await readVaultJson(gh, loc);
  return vault ? { kind: 'unlock', vault } : { kind: 'setup' }; // repo without vault.json = interrupted setup
}

async function ensureRepo(
  gh: GitHubClient,
  owner: string,
  name: string,
  description: string,
): Promise<void> {
  if (await gh.getRepo(owner, name)) return;
  try {
    await gh.createRepo(name, description);
  } catch (e) {
    if (e instanceof RepoExistsError) throw new NoAccessError(name);
    throw e;
  }
}

/**
 * Create both repos (idempotent, so an interrupted setup can resume), then write vault.json last:
 * its presence marks setup as complete. Call only after the user has confirmed the recovery key.
 */
export async function setupVault(
  gh: GitHubClient,
  loc: VaultLocation,
  created: CreatedVault,
  now: () => Date = () => new Date(),
): Promise<Root> {
  const names = repoNames(loc.prefix);
  const dataRepo = names.data(1);
  await ensureRepo(gh, loc.owner, names.index, 'RepoVault encrypted index. Do not edit by hand.');
  await ensureRepo(gh, loc.owner, dataRepo, 'RepoVault encrypted data. Do not edit by hand.');
  await gh.commitFiles(
    loc.owner,
    dataRepo,
    [{ path: 'README.md', content: utf8(repoReadme('data')) }],
    'rv: init',
  );

  const existing = await readVaultJson(gh, loc);
  if (existing) {
    // Our own earlier attempt got through (e.g. the response was lost): that's success.
    if (existing.keyCheck === created.vault.keyCheck) return openRoot(gh, loc, created.unlocked);
    throw new AlreadySetUpError(existing);
  }

  const ts = now().toISOString();
  const root: Root = {
    ...emptyRoot(
      { chunkSize: CHUNK_SIZE.default, shardCapBytes: DEFAULT_SHARD_CAP, spaceSaver: false },
      ts,
    ),
    shards: [{ id: '0001', repo: dataRepo, createdAt: ts, bytesUsed: 0, sealed: false }],
  };
  const sealed = await sealManifestObject(await manifestKey(created.unlocked.dek), ROOT_PATH, root);
  await gh.commitFiles(
    loc.owner,
    names.index,
    [
      { path: 'README.md', content: utf8(repoReadme('index')) },
      { path: ROOT_PATH, content: sealed },
      { path: 'vault.json', content: utf8(`${JSON.stringify(created.vault, null, 2)}\n`) },
    ],
    'rv: init',
  );
  return root;
}

/**
 * Write a re-keyed vault.json (new passphrase or recovery key). Refuses if the repo holds a
 * different vault (keyCheck differs), so a stale tab can't clobber another vault.
 */
export async function saveVaultJson(
  gh: GitHubClient,
  loc: VaultLocation,
  vault: VaultJson,
): Promise<void> {
  const index = repoNames(loc.prefix).index;
  await gh.commitTree(loc.owner, index, async (ctx) => {
    const current = await ctx.read('vault.json');
    if (!current || parseVaultJson(fromUtf8(current)).keyCheck !== vault.keyCheck)
      throw new Error('vault.json on GitHub belongs to a different vault');
    const sha = await gh.createBlob(loc.owner, index, utf8(`${JSON.stringify(vault, null, 2)}\n`));
    return { changes: [{ path: 'vault.json', sha }], message: 'rv: update key wrapping' };
  });
}

/** Shard rollover: create data repo `n` (idempotent) with its README. */
export async function createDataShard(
  gh: GitHubClient,
  loc: VaultLocation,
  n: number,
): Promise<string> {
  const repo = repoNames(loc.prefix).data(n);
  await ensureRepo(gh, loc.owner, repo, 'RepoVault encrypted data. Do not edit by hand.');
  if (!(await gh.readFile(loc.owner, repo, 'README.md'))) {
    await gh.commitFiles(
      loc.owner,
      repo,
      [{ path: 'README.md', content: utf8(repoReadme('data')) }],
      'rv: init',
    );
  }
  return repo;
}

/** After unlock: fetch and decrypt the manifest root (proves the key and the repo agree). */
export async function openRoot(
  gh: GitHubClient,
  loc: VaultLocation,
  unlocked: UnlockedVault,
): Promise<Root> {
  const bytes = await gh.readFile(loc.owner, repoNames(loc.prefix).index, ROOT_PATH);
  if (!bytes) throw new Error('manifest/root.enc is missing from the index repo');
  return parseRoot(await openManifestObject(await manifestKey(unlocked.dek), ROOT_PATH, bytes));
}
