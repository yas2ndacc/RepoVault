/**
 * SPEC §12 Phase 2: no tokens or secrets in the built JS. Runs against apps/web/dist when present
 * (CI builds first; see scripts/check-bundle.ts, which the build script also runs).
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scanBundle } from '../../../scripts/check-bundle';

const DIST = fileURLToPath(new URL('../dist', import.meta.url));

describe.skipIf(!existsSync(DIST))('built bundle', () => {
  it('contains no GitHub tokens, client secret or secret env names', () => {
    expect(scanBundle(DIST)).toEqual([]);
  });
});
