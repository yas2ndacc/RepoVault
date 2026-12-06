/// <reference lib="webworker" />
/** Worker entry: exposes the media/crypto helpers over Comlink (SPEC §6.1 worker pool). */
import { expose } from 'comlink';
import { analyzeImage, encryptChunk, sha256File, thumbFromBitmap, toAvif } from './media';

const api = { sha256File, analyzeImage, encryptChunk, thumbFromBitmap, toAvif };
export type MediaWorkerApi = typeof api;
expose(api);
