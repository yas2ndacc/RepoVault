/// <reference lib="webworker" />
import type { CreatedVault, UnlockedVault } from '@repovault/core';
import { inlineKdf, toKdfError, type KdfRequest, type KdfResponse, type RekeyResult } from './kdf';

globalThis.addEventListener('message', (e: MessageEvent<KdfRequest>) => {
  const req = e.data;
  const run: Promise<CreatedVault | UnlockedVault | RekeyResult> =
    req.op === 'create'
      ? inlineKdf.create(req.passphrase)
      : req.op === 'unlock'
        ? inlineKdf.unlock(req.vault, req.secret)
        : inlineKdf.rekey(req.vault, req.secret, req.change);
  run.then(
    (result) => postMessage({ id: req.id, ok: true, result } satisfies KdfResponse),
    (err: unknown) => postMessage(toKdfError(req.id, err)),
  );
});
