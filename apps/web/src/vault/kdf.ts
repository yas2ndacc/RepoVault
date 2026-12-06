/**
 * Argon2id is slow on purpose (≈ 0.5–1.5 s), so it runs in a Web Worker to keep the UI responsive.
 * The non-extractable DEK CryptoKey comes back by structured clone; raw key bytes never cross.
 * Tests use `inlineKdf`, the same functions without a worker.
 */
import {
  type CreatedVault,
  RepoVaultError,
  type Secret,
  type UnlockedVault,
  type VaultJson,
  WrongKeyError,
  changePassphrase,
  createVault,
  regenerateRecoveryKey,
  unlockVault,
} from '@repovault/core';

/** Re-wrap the vault key: new passphrase, or a fresh recovery key (returned once, to show). */
export type Rekey = { kind: 'passphrase'; newPassphrase: string } | { kind: 'recovery' };
export type RekeyResult = { vault: VaultJson; recoveryKey?: string };

export interface KdfRunner {
  create(passphrase: string): Promise<CreatedVault>;
  unlock(vault: VaultJson, secret: Secret): Promise<UnlockedVault>;
  rekey(vault: VaultJson, current: Secret, change: Rekey): Promise<RekeyResult>;
}

export const inlineKdf: KdfRunner = {
  create: (passphrase) => createVault({ passphrase }),
  unlock: (vault, secret) => unlockVault(vault, secret),
  rekey: async (vault, current, change) =>
    change.kind === 'passphrase'
      ? { vault: await changePassphrase(vault, current, change.newPassphrase) }
      : regenerateRecoveryKey(vault, current),
};

export type KdfRequest =
  | { id: number; op: 'create'; passphrase: string }
  | { id: number; op: 'unlock'; vault: VaultJson; secret: Secret }
  | { id: number; op: 'rekey'; vault: VaultJson; secret: Secret; change: Rekey };
export type KdfResponse =
  | { id: number; ok: true; result: CreatedVault | UnlockedVault | RekeyResult }
  | { id: number; ok: false; code: string; message: string };

/** Browser implementation: one worker per call, terminated afterwards (frees the 64 MiB). */
export const workerKdf: KdfRunner = {
  create: (passphrase) => runInWorker({ op: 'create', passphrase }) as Promise<CreatedVault>,
  unlock: (vault, secret) => runInWorker({ op: 'unlock', vault, secret }) as Promise<UnlockedVault>,
  rekey: (vault, secret, change) =>
    runInWorker({ op: 'rekey', vault, secret, change }) as Promise<RekeyResult>,
};

let nextId = 1;

type KdfOp =
  | { op: 'create'; passphrase: string }
  | { op: 'unlock'; vault: VaultJson; secret: Secret }
  | { op: 'rekey'; vault: VaultJson; secret: Secret; change: Rekey };

function runInWorker(req: KdfOp): Promise<CreatedVault | UnlockedVault | RekeyResult> {
  const worker = new Worker(new URL('./kdf.worker.ts', import.meta.url), { type: 'module' });
  const id = nextId++;
  return new Promise<CreatedVault | UnlockedVault | RekeyResult>((resolve, reject) => {
    worker.onmessage = (e: MessageEvent<KdfResponse>) => {
      if (e.data.id !== id) return;
      worker.terminate();
      if (e.data.ok) resolve(e.data.result);
      else
        reject(
          e.data.code === 'wrong_key'
            ? new WrongKeyError()
            : new KdfError(e.data.code, e.data.message),
        );
    };
    worker.onerror = () => {
      worker.terminate();
      reject(new KdfError('worker', 'key derivation worker failed'));
    };
    worker.postMessage({ id, ...req } as KdfRequest);
  });
}

export class KdfError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'KdfError';
  }
}

/** Errors crossing the worker boundary keep only code + message (never secrets). */
export function toKdfError(id: number, e: unknown): KdfResponse {
  return e instanceof RepoVaultError
    ? { id, ok: false, code: e.code, message: e.message }
    : { id, ok: false, code: 'unknown', message: 'key derivation failed' };
}
