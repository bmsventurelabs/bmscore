import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Opt-in by config file: a package joins the workspace test run by adding its
    // own vitest.config.ts. Keeps `pnpm test` working while packages are still stubs.
    //
    // `infra/*` was missing until Stage 14, and its absence was not visible: the roadmap
    // recorded a synth-time egress audit as done, and a test file placed under
    // `infra/cdk/test/` could not be *collected*, so it would have passed by not
    // existing. Widening this glob is what makes `infra/cdk/test/egress.test.ts` real.
    projects: [
      'packages/*/vitest.config.ts',
      'apps/*/vitest.config.ts',
      'infra/*/vitest.config.ts',
    ],
  },
});
