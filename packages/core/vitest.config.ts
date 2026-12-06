import { defineProject } from 'vitest/config';

export default defineProject({
  // Argon2id at the SPEC minimum (64 MiB) takes a few hundred ms per call.
  test: { name: 'core', include: ['test/**/*.test.ts'], testTimeout: 30_000 },
});
