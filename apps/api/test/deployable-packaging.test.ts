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
const DEPLOYABLE = ['api', 'web', 'worker', 'provisioning-task'];

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.svelte-kit') continue;
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|svelte)$/.test(entry)) found.push(full);
    }
  };
  try {
    walk(dir);
  } catch {
    return [];
  }
  return found;
}

/** Bare module specifiers, reduced to the package name a resolver would look up. */
function importedPackages(files: readonly string[]): Set<string> {
  const packages = new Set<string>();
  const pattern = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1]!;
      // Relative paths, node builtins, and SvelteKit's `$app`/`$lib` aliases are not
      // packages and are never installed.
      if (/^[.$]/.test(specifier) || specifier.startsWith('node:')) continue;
      const parts = specifier.split('/');
      packages.add(specifier.startsWith('@') ? `${parts[0]!}/${parts[1]!}` : parts[0]!);
    }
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
