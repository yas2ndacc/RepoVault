import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: ['packages/*', 'apps/*'],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**', 'apps/worker/src/**'],
      thresholds: {
        // SPEC §12 Phase 1: 95%+ line coverage on packages/core.
        'packages/core/src/**': { lines: 95, statements: 95, functions: 95, branches: 90 },
      },
    },
  },
});
