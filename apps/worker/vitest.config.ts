import { defineConfig } from 'vitest/config';

// T-1434: `createTestDatabase()` builds the whole PGlite schema in a `beforeAll`, which can pass vitest's default 10 s hook timeout on a
// loaded runner. Only hookTimeout is set; include, pool, environment and testTimeout stay vitest's defaults.
export default defineConfig({
  test: {
    hookTimeout: 60_000,
  },
});
