/**
 * Comlink worker pool, size clamp(hardwareConcurrency − 1, 1, 4) (SPEC §6.1). Implements the
 * uploader's MediaProcessor and ChunkEncryptor. CryptoKeys cross by structured clone (they stay
 * non-extractable); chunk bytes come back as transferables.
 */
import type { Classified, CompressionAlg, EncryptedChunk } from '@repovault/core';
import { type Remote, transfer, wrap } from 'comlink';
import type { MediaWorkerApi } from './media.worker';
import type { ChunkEncryptor, MediaInfo, MediaProcessor } from './uploader';
import { videoPoster } from './video';

export class WorkerPool implements MediaProcessor, ChunkEncryptor {
  private workers: { worker: Worker; api: Remote<MediaWorkerApi>; busy: number }[] = [];

  constructor(size = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1))) {
    for (let i = 0; i < size; i++) {
      const worker = new Worker(new URL('./media.worker.ts', import.meta.url), { type: 'module' });
      this.workers.push({ worker, api: wrap<MediaWorkerApi>(worker), busy: 0 });
    }
  }

  private async run<T>(fn: (api: Remote<MediaWorkerApi>) => Promise<T>): Promise<T> {
    const w = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
    w.busy++;
    try {
      return await fn(w.api);
    } finally {
      w.busy--;
    }
  }

  sha256(file: Blob): Promise<string> {
    return this.run((api) => api.sha256File(file));
  }

  async analyze(file: File, c: Classified): Promise<MediaInfo> {
    if (c.kind === 'image') return this.run((api) => api.analyzeImage(file, c));
    if (c.kind === 'video') {
      const v = await videoPoster(file);
      if (!v) return {};
      const thumb = await this.run((api) => api.thumbFromBitmap(transfer(v.bitmap, [v.bitmap])));
      return { thumb, width: v.width, height: v.height, durationSec: v.durationSec };
    }
    return {};
  }

  async toAvif(file: File, c: Classified): Promise<Uint8Array | null> {
    return this.run((api) => api.toAvif(file, c));
  }

  encrypt(
    file: Blob,
    index: number,
    o: { key: CryptoKey; fileId: string; chunkSize: number; compression: CompressionAlg },
  ): Promise<EncryptedChunk> {
    return this.run((api) => api.encryptChunk(file, index, o));
  }

  terminate(): void {
    this.workers.forEach((w) => w.worker.terminate());
    this.workers = [];
  }
}
