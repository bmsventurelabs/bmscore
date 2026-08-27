import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'templates',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // These suites talk to the local Postgres from docker-compose through `local://`
    // secret references, which the credentials provider honours only in local mode.
    env: { BMSCORE_RUNTIME_MODE: 'local' },
    // Installing a template runs real DDL for six collections and their relationship
    // junction tables, then drives a real workflow run. That is slower than a unit suite.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
