import { type CreatedVault, KDF_MIN, changePassphrase, createVault } from '@repovault/core';
import { GitHubClient, RateBudget } from '@repovault/github';
import { FakeGitHub } from '@repovault/github/testing';
import type { KdfRunner } from '../src/vault/kdf';
import { inlineKdf } from '../src/vault/kdf';

export const PASS = 'tangerine osprey cobalt lantern';

export function fakeClient(login = 'octo') {
  const gh = new FakeGitHub(login);
  const client = new GitHubClient({
    fetch: gh.fetch,
    resilience: false,
    budget: new RateBudget(1e9, 1e9),
    token: { get: async () => 'ghu_test', refresh: async () => 'ghu_test' },
  });
  return { gh, client };
}

/** createVault at the SPEC-minimum KDF, without device calibration (fast, deterministic cost). */
export function quickCreate(passphrase = PASS): Promise<CreatedVault> {
  return createVault({
    passphrase,
    kdf: { alg: 'argon2id', ...KDF_MIN, salt: crypto.getRandomValues(new Uint8Array(16)) },
  });
}

export const testKdf: KdfRunner = {
  create: quickCreate,
  unlock: inlineKdf.unlock,
  rekey: async (vault, current, change) =>
    change.kind === 'passphrase'
      ? {
          vault: await changePassphrase(vault, current, change.newPassphrase, {
            kdf: { alg: 'argon2id', ...KDF_MIN, salt: crypto.getRandomValues(new Uint8Array(16)) },
          }),
        }
      : inlineKdf.rekey(vault, current, change),
};

import type { FileEntry } from '@repovault/core';
import { MemoryBlobCache } from '../src/vault/cache';
import { ManifestStore } from '../src/vault/manifest-store';
import { setupVault } from '../src/vault/service';

export const LOC = { owner: 'octo', prefix: 'repovault' };

/** A set-up vault on a fake GitHub, plus a way to open more "tabs" on it. */
export async function freshVault() {
  const { gh, client } = fakeClient();
  const created = await quickCreate();
  await setupVault(client, LOC, created);
  const open = async (cache = new MemoryBlobCache()) =>
    ManifestStore.load(client, LOC, created.unlocked, cache);
  return { gh, client, created, open };
}

let n = 0;
export function entry(over: Partial<FileEntry> = {}): FileEntry {
  n++;
  const id = n.toString(16).padStart(32, '0');
  return {
    id,
    name: `IMG_${n}.jpg`,
    mime: 'image/jpeg',
    kind: 'image',
    size: 1000 + n,
    sha256: n.toString(16).padStart(64, '0'),
    uploadedAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:00:00.000Z',
    albumIds: [],
    favorite: false,
    transform: { compression: 'none' },
    chunkSize: 8388608,
    chunks: [],
    ...over,
  };
}
