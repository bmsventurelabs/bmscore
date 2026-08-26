/**
 * A `WorkspaceScope` for tests.
 *
 * Lives here rather than beside `makeTestRuntime` in `@bmscore/tenant-runtime` for the
 * ordinary reason: this package owns the type and the constructor, and
 * `tenant-runtime` cannot import it without creating a cycle. Each package supplies the
 * fixture for the type it owns.
 *
 * Shipped rather than test-only, for the same reason as `makeTestRuntime`: a fixture in
 * `src/` is type-checked on every build and so cannot drift behind the type it builds.
 */
import { makeTestRuntime, type TestRuntimeOverrides } from '@bmscore/tenant-runtime';
import type { Role } from '@bmscore/control-plane';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import { ReachableSet, type ShareGrant } from './reachable.js';
import { WorkspaceScope } from './scope.js';

export interface TestScopeOverrides {
  runtime?: TenantRuntime;
  runtimeOverrides?: TestRuntimeOverrides;
  workspaceId?: number;
  workspaceKey?: string;
  workspaceName?: string;
  role?: Role;
  /** Shares granted *into* this workspace. Empty by default — deny is the default. */
  shares?: readonly ShareGrant[];
}

/**
 * Defaults to workspace 1 / `general`, which is what the 0006 migration seeds, so a test
 * that does not care about workspaces gets the one every tenant actually has.
 *
 * `role: 'owner'` by default: most tests are exercising something other than the role
 * check, and a test that *is* exercising it will say so.
 */
export function makeTestScope(overrides: TestScopeOverrides = {}): WorkspaceScope {
  const runtime = overrides.runtime ?? makeTestRuntime(overrides.runtimeOverrides ?? {});
  const workspaceId = overrides.workspaceId ?? 1;

  return new WorkspaceScope(
    runtime,
    workspaceId,
    overrides.workspaceKey ?? 'general',
    overrides.workspaceName ?? 'General',
    overrides.role ?? 'owner',
    new ReachableSet(workspaceId, overrides.shares ?? []),
  );
}
