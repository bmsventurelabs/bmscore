import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Opt-in by config file: a package joins the workspace test run by adding its
    // own vitest.config.ts. Keeps `pnpm test` working while packages are still stubs.
    projects: ['packages/*/vitest.config.ts', 'apps/*/vitest.config.ts'],
  },
});
