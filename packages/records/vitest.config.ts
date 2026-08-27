import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'records',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // These suites talk to the local Postgres from docker-compose through `local://`
    // secret references, which the credentials provider honours only in local mode.
    env: { BMSCORE_RUNTIME_MODE: 'local' },
    // The schema-manager and record-engine suites run real DDL against the local
    // Postgres from docker-compose; a mocked pool would prove nothing about whether
    // the SQL they generate is valid. They are slower than the unit suites.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
