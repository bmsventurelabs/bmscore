import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { name: 'provisioning-task', environment: 'node', include: ['src/**/*.test.ts'] },
});
