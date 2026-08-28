import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

/**
 * The first test project in `apps/web`.
 *
 * `decisions.md` §5 has recorded "apps/web has no component or end-to-end tests" since
 * Phase 6, and both defects that shipped here were caught by clicking. This does not
 * close that — it is not a component harness and it renders nothing.
 *
 * What it does is give the **pure logic** in `src/lib` somewhere to be tested, starting
 * with the one piece of it that is a correctness trap rather than a preference:
 * `format.ts`, where treating a calendar date as an instant silently shifts it by a day
 * for anyone west of Greenwich. That belongs in a test rather than in a reviewer's head.
 *
 * `include` is deliberately narrow. Widening it to `src/**` invites somebody to add a
 * component test with no DOM environment configured and get a confusing failure; the
 * moment a component harness is wanted, this file is where that decision gets made.
 */
export default defineConfig({
  test: {
    name: 'web',
    environment: 'node',
    include: ['src/lib/**/*.test.ts'],
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
});
