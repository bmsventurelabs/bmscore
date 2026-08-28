import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The app's shell hierarchy, asserted where it actually lives: the route tree.
 *
 * "The organisation rail stays mounted inside a workspace" is a **routing** fact, not a
 * rendering one. It is true because `w/[workspaceKey]` is a descendant of
 * `(org)/layout.tsx`, and it would stop being true the moment somebody moved that folder
 * back out — which is exactly what the previous arrangement did, and why entering a
 * workspace felt like leaving the organisation.
 *
 * Proving it by rendering would mean executing two async Server Components that fetch
 * from the API and read cookies, which is a Next.js harness this project does not have.
 * Checking the tree costs four `existsSync` calls and fails on the real cause.
 *
 * The second thing this pins is that **no URL moved**. `(org)` and `(dashboard)` are
 * route groups, so `/home` and `/w/<key>/data` are unchanged by the nesting — a fact
 * that is easy to state and easy to break by renaming a group to something without
 * parentheses.
 */
/*
  `path.join`, not `new URL(…, import.meta.url)`. Every segment here contains brackets or
  parentheses, and the URL constructor percent-encodes them — `(org)` becomes `%28org%29`
  and every check silently reports "missing".
*/
const here = dirname(fileURLToPath(import.meta.url));
const app = (path: string) => join(here, ...path.split('/'));

describe('route structure', () => {
  it('nests the workspace subtree inside the organisation shell', () => {
    expect(existsSync(app('(org)/layout.tsx'))).toBe(true);
    expect(existsSync(app('(org)/w/[workspaceKey]/layout.tsx'))).toBe(true);
  });

  it('has no second shell beside it', () => {
    expect(existsSync(app('(workspace)'))).toBe(false);
  });

  it('gives the dashboard pages their own gutter, below the shared shell', () => {
    expect(existsSync(app('(org)/(dashboard)/layout.tsx'))).toBe(true);
    expect(existsSync(app('(org)/(dashboard)/home/page.tsx'))).toBe(true);
  });

  it.each(['data', 'automations', 'ai', 'trash'])(
    'keeps the %s tool at its original URL',
    (tool) => {
      expect(existsSync(app(`(org)/w/[workspaceKey]/${tool}/page.tsx`))).toBe(true);
    },
  );
});
