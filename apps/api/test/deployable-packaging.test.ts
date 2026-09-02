/**
 * Every deployable app must declare the packages it imports.
 *
 * This exists because of a bug that reached a real deployment and could not have been
 * caught by any test that ran locally. `apps/api/src/services/provision-shared-locally.ts`
 * imports `pg`; `apps/api/package.json` did not declare it. Locally that resolves fine —
 * pnpm puts `pg` in the workspace root for half a dozen other packages, and `tsx` walks
 * up to find it. The Docker images install each app's declared dependencies only, so in
 * ECS the API container exited on startup with ERR_MODULE_NOT_FOUND and the service
 * never became healthy:
 *
 *     Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'pg' imported from
 *     /app/apps/api/dist/services/provision-shared-locally.js
 *
 * Typecheck, lint and 280 unit tests were all green. The only signal was a deployment
 * circuit breaker, which is an expensive place to learn it.
 *
 * The check is deliberately about *packaging*, not correctness, so it asserts the one
 * property a container needs: nothing is imported that pnpm will not install beside it.
 *
 * It lives in the API's suite because that is a suite that runs, and because `apps/web`
 * has none — but it covers every deployable app, not just this one.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Every app with a Dockerfile is shipped as its own image and must stand alone. */
const DEPLOYABLE = ['api', 'web', 'worker', 'provisioning-task', 'email-sender', 'egress'];

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.next') continue;
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry)) found.push(full);
    }
  };
  try {
    walk(dir);
  } catch {
    return [];
  }
  return found;
}

/**
 * Whether a specifier names something pnpm has to install.
 *
 * Three kinds do not, and each is excluded for its own reason:
 *
 *   - **Relative paths** (`./x`, `../x`) resolve inside the image.
 *   - **Node builtins** (`node:fs`) are the runtime.
 *   - **`tsconfig` path aliases** — `@/lib` in `apps/web`, mapped to `./src/*`. It *looks*
 *     like a scoped package because it starts with `@`, but a real scope is non-empty
 *     (`@bmscore/records`), and `@/` has none. Next.js resolves it at build time, so it
 *     can never produce the `ERR_MODULE_NOT_FOUND` this file exists to prevent.
 *     `$app`/`$lib` were the SvelteKit equivalent and are gone with it.
 *
 * Everything else is treated as a package and must be declared. Erring that way is
 * deliberate: a false positive here is a one-line fix, and a false negative is a
 * container that will not start.
 */
function isPackageSpecifier(specifier: string): boolean {
  if (specifier.startsWith('.')) return false;
  if (specifier.startsWith('node:')) return false;
  // A path alias, not a scope. `@/lib` splits to an empty scope; `@bmscore/x` does not.
  if (specifier.startsWith('@/')) return false;
  return true;
}

/**
 * Bare module specifiers that survive compilation, reduced to the package name a
 * resolver would look up.
 *
 * **`import type` is excluded**, and that exclusion is about what this file is for
 * rather than about tidiness. A type-only import is erased by `tsc` and never appears in
 * the emitted JavaScript, so it cannot produce the `ERR_MODULE_NOT_FOUND` this test
 * exists to prevent — there is nothing at runtime for pnpm to have failed to install.
 *
 * The distinction became load-bearing with `apps/email-sender`, which imports Lambda's
 * event shapes from `aws-lambda`. That package is **types only**: `@types/aws-lambda`
 * provides it, there is no runtime package of that name at all, and declaring one to
 * satisfy this check would mean adding a dependency that does not exist.
 *
 * A value import of the same specifier is still caught, which is the property worth
 * keeping: erring toward a false positive is a one-line fix, and a false negative is a
 * container that will not start.
 */
function importedPackages(files: readonly string[]): Set<string> {
  const packages = new Set<string>();
  // The optional `type` keyword is what does the work here: `import type {` and
  // `export type {` are matched and skipped, while a plain `import {` is not.
  const pattern = /(?:^|[\s;])(?:import|export)\s+(type\s+)?[^'"]*?from\s*['"]([^'"]+)['"]/gm;
  /**
   * Dynamic `import('x')` and bare `import 'x'`. Neither has a `from`, and neither can
   * be type-only, so they are matched separately and always count.
   *
   * Both alternatives are anchored at a line start, whitespace or a semicolon, and both
   * require either a `(` or whitespace before the quote. Without that anchor the JSX
   * attribute `value="import"` matched — `import` immediately followed by a quote — and
   * captured the rest of the element as a package name. The failure was loud, which is
   * the right direction for this check to err, but it is still a false positive and the
   * fix belongs here rather than in whatever file happens to contain the word.
   */
  const sideEffectPattern =
    /(?:^|[\s;])import\s*\(\s*['"]([^'"]+)['"]|(?:^|[\s;])import\s+['"]([^'"]+)['"]/gm;

  const add = (specifier: string) => {
    if (!isPackageSpecifier(specifier)) return;
    const parts = specifier.split('/');
    packages.add(specifier.startsWith('@') ? `${parts[0]!}/${parts[1]!}` : parts[0]!);
  };

  for (const file of files) {
    const source = readFileSync(file, 'utf8');

    for (const match of source.matchAll(pattern)) {
      if (match[1]) continue; // `import type` / `export type` — erased at compile time.
      add(match[2]!);
    }
    // One alternative or the other matched, never both.
    for (const match of source.matchAll(sideEffectPattern)) add((match[1] ?? match[2])!);
  }
  return packages;
}

describe.each(DEPLOYABLE)('apps/%s', (app) => {
  it('declares every package it imports', () => {
    const root = path.join(WORKSPACE, 'apps', app);
    const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    const declared = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ]);

    const undeclared = [...importedPackages(sourceFiles(path.join(root, 'src')))]
      .filter((name) => !declared.has(name))
      .sort();

    expect(undeclared).toEqual([]);
  });
});
