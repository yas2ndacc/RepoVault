/// <reference lib="webworker" />
import { inlineKdf, toKdfError, type KdfRequest, type KdfResponse } from './kdf';

globalThis.addEventListener('message', (e: MessageEvent<KdfRequest>) => {
  const req = e.data;
  const run =
    req.op === 'create'
      ? inlineKdf.create(req.passphrase)
      : inlineKdf.unlock(req.vault, req.secret);
  run.then(
    (result) => postMessage({ id: req.id, ok: true, result } satisfies KdfResponse),
    (err: unknown) => postMessage(toKdfError(req.id, err)),
  );
});
