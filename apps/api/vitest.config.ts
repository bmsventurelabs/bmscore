import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'api',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Fastify's request logging is useful in production and pure noise in test output.
    env: { LOG_LEVEL: 'silent' },
  },
});
