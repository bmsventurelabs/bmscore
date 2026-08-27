import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'api',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Fastify's request logging is useful in production and pure noise in test output.
    // The suites reach the local Postgres from docker-compose through `local://`
    // secret references, which the credentials provider honours only in local mode.
    env: { LOG_LEVEL: 'silent', BMSCORE_RUNTIME_MODE: 'local' },
  },
});
