import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'templates',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Installing a template runs real DDL for six collections and their relationship
    // junction tables, then drives a real workflow run. That is slower than a unit suite.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
