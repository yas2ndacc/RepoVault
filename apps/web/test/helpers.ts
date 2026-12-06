import { type CreatedVault, KDF_MIN, createVault } from '@repovault/core';
import { GitHubClient } from '@repovault/github';
import { FakeGitHub } from '@repovault/github/testing';
import type { KdfRunner } from '../src/vault/kdf';
import { inlineKdf } from '../src/vault/kdf';

export const PASS = 'tangerine osprey cobalt lantern';

export function fakeClient(login = 'octo') {
  const gh = new FakeGitHub(login);
  const client = new GitHubClient({
    fetch: gh.fetch,
    resilience: false,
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

export const testKdf: KdfRunner = { create: quickCreate, unlock: inlineKdf.unlock };
