import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { name: 'tenant-db', environment: 'node', include: ['src/**/*.test.ts'] },
});
