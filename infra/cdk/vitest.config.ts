import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'infra-cdk',
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Synthesising eight stacks, one of which builds nothing but still walks the
    // construct tree, is slower than a unit test and much faster than a deploy.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
