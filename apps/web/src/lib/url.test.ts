/**
 * Tests for the organisation-scoped URL helpers, plus a guard against the defect that
 * made them necessary.
 *
 * The guard is the point of this file. Seven forms across Workflows and Approvals were
 * dead in the browser for months because `action="?/create"` silently drops `?org=`,
 * and nothing caught it: the acceptance suite drives the API rather than the browser,
 * and `apps/web` has no component tests. A grep over the source is not an elegant test,
 * but it runs in milliseconds, needs no jsdom and no browser driver, and it fails on
 * exactly the mistake that actually happened.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { orgAction, orgSwitchHref, withParams } from './url.js';

const ORG = '01m0w9b229qa0vt3t6ans3ccv3';

describe('orgAction', () => {
  it('keeps the organisation on the action URL', () => {
    expect(orgAction('create', ORG)).toBe(`?/create&org=${ORG}`);
  });
});

describe('withParams', () => {
  const url = new URL('https://app.example/data/work_orders?sort=field_1&dir=asc&cursor=abc');

  it('preserves the parameters it was not asked to change', () => {
    const next = withParams(url, { dir: 'desc' }, ORG);
    expect(next).toContain('sort=field_1');
    expect(next).toContain('dir=desc');
    expect(next).toContain('cursor=abc');
  });

  it('removes a parameter set to null', () => {
    expect(withParams(url, { cursor: null }, ORG)).not.toContain('cursor=');
  });

  it('always forces the organisation, even if the URL carries another', () => {
    const foreign = new URL('https://app.example/data?org=someone-elses-org');
    expect(withParams(foreign, {}, ORG)).toContain(`org=${ORG}`);
    expect(withParams(foreign, {}, ORG)).not.toContain('someone-elses-org');
  });

  it('keeps the pathname', () => {
    expect(withParams(url, {}, ORG).startsWith('/data/work_orders?')).toBe(true);
  });
});

describe('orgSwitchHref', () => {
  // Switching organisation deliberately drops the deep path and every query parameter:
  // both name rows, fields and positions inside one tenant's database.
  it('truncates a record path to its section', () => {
    expect(orgSwitchHref('/data/work_orders', ORG)).toBe(`/data?org=${ORG}`);
  });

  it('truncates a run path to its section', () => {
    expect(orgSwitchHref('/runs/812', ORG)).toBe(`/runs?org=${ORG}`);
  });

  it('leaves a section path alone', () => {
    expect(orgSwitchHref('/approvals', ORG)).toBe(`/approvals?org=${ORG}`);
  });

  it('falls back to the dashboard at the root', () => {
    expect(orgSwitchHref('/', ORG)).toBe(`/dashboard?org=${ORG}`);
  });
});

/**
 * Every form inside the `(app)` group posts to an organisation-scoped action, so every
 * one of them must carry the organisation. A bare `action="?/name"` there is the bug.
 */
describe('no form in the (app) group drops the organisation', () => {
  const routes = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'routes', '(app)');

  function svelteFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return svelteFiles(full);
      return entry.name.endsWith('.svelte') ? [full] : [];
    });
  }

  it.each(svelteFiles(routes).map((file) => [path.relative(routes, file), file]))(
    '%s',
    (_name, file) => {
      const source = readFileSync(file, 'utf8');
      // `action="/logout"` is an absolute path with no action name and needs no org.
      const bare = [...source.matchAll(/action="(\?\/[a-zA-Z]+)"/g)].map((m) => m[1]);
      expect(bare, `use orgAction(...) instead of ${bare.join(', ')}`).toEqual([]);
    },
  );
});
