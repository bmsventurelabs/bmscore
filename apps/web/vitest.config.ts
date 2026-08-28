import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

/**
 * The `web` test project.
 *
 * ## What this used to say, and what changed
 *
 * This file previously ran in a `node` environment over `src/lib` only, and its comment
 * explained why: it was a place for **pure logic**, not a component harness, and
 * widening `include` without configuring a DOM would hand somebody a confusing failure.
 * It also said that "the moment a component harness is wanted, this file is where that
 * decision gets made".
 *
 * This is that moment. `decisions.md` has carried "apps/web has no component or
 * end-to-end tests" since Phase 6, and every UI defect this repo has shipped was found
 * by a person clicking: a hydration mismatch in Stage 5, and a render function passed
 * across the RSC boundary in Stage 11 — which `tsc` accepts and React refuses at run
 * time. A refactor that moves every route and rewrites both shells is not the change to
 * make with that gap still open.
 *
 * ## What it is, and what it still is not
 *
 * `jsdom` plus Testing Library, in the **same** vitest project — not a second framework.
 * Playwright is still not here, so this covers components in isolation and proves
 * nothing about a real browser, a real server render, or a real navigation. The
 * `decisions.md` entry is narrowed accordingly rather than struck out.
 *
 * `css: false` is deliberate. Chakra emits styles through Emotion at run time and these
 * tests assert on structure, roles and state attributes — never on computed colour.
 * Asserting a colour here would pin the token indirection this refactor exists to
 * introduce.
 */
export default defineConfig({
  test: {
    name: 'web',
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    /*
      Higher than the 5s default, and only for this project.

      A component test here imports the app's whole Chakra system — tokens, semantic
      tokens, recipes, slot recipes — and Emotion compiles it on first render. In
      isolation that is comfortably under a second; inside `pnpm test`, where 64 files
      across the monorepo run in parallel and several of them are hitting real
      PostgreSQL, one render was measured at 6.9s and tripped the default.

      That is a machine-load artifact, not a slow test, and the failure it produces is
      the worst kind: red on a full run, green on a rerun, with nothing wrong. A ceiling
      generous enough to absorb the contention is the honest fix; it still fails a test
      that genuinely hangs.
    */
    testTimeout: 20_000,
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      /*
        Client Components import Server Actions, and Next replaces that edge with an RPC
        stub at build time. Vitest follows it for real and trips `server-only`'s guard, so
        the guard is stubbed here — and only here. See `src/test/server-only-stub.ts`.
      */
      'server-only': fileURLToPath(new URL('./src/test/server-only-stub.ts', import.meta.url)),
    },
  },
});
