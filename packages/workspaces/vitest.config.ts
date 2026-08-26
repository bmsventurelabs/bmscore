import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'workspaces',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
