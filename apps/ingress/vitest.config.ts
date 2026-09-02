import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'ingress',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    env: { LOG_LEVEL: 'silent', BMSCORE_RUNTIME_MODE: 'local' },
  },
});
