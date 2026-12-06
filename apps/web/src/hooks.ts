import { useSyncExternalStore } from 'react';
import type { ManifestStore } from './vault/manifest-store';
import type { Uploader } from './vault/uploader';

/** Re-render when the manifest changes; returns its version number. */
export function useManifestVersion(m: ManifestStore): number {
  return useSyncExternalStore(
    (cb) => m.subscribe(cb),
    () => m.version,
  );
}

export function useUploaderVersion(u: Uploader): number {
  return useSyncExternalStore(
    (cb) => u.subscribe(cb),
    () => u.version,
  );
}
