import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'control-plane',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
  },
});
