import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'workflows',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // These suites talk to the local Postgres from docker-compose through `local://`
    // secret references, which the credentials provider honours only in local mode.
    env: { BMSCORE_RUNTIME_MODE: 'local' },
    // These drive real LangGraph checkpoints against the local Postgres from
    // docker-compose: a run is started, parked on an interrupt and resumed. Checkpoint
    // setup alone is slower than a unit suite.
    testTimeout: 90_000,
    hookTimeout: 120_000,
  },
});
