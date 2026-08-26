/**
 * WorkspaceScope — the one description of *who is asking, inside which workspace*.
 *
 * `TenantRuntime` answers "where does this tenant's infrastructure live". This answers
 * "which part of it may this request touch", and it carries the runtime inside itself so
 * the two can never be paired wrongly.
 *
 * ## Why it replaces `TenantRuntime` downstream rather than travelling beside it
 *
 * `decisions.md` invariant 2 says everything downstream takes a `TenantRuntime` as an
 * argument, "which is what makes 'could this touch the wrong tenant?' a structural
 * question rather than a review question". A workspace needs the same property, and only
 * one shape gives it:
 *
 *   - A second argument, `(runtime, scope)`, permits a mismatched pair — runtime for
 *     tenant A, scope for a workspace in tenant B — with nothing structural to stop it.
 *   - A `workspaceId` field *on* `TenantRuntime` is worse still. That object is cached
 *     by the resolver and is the pool cache key in `TenantConnectionManager`; hanging a
 *     request-varying, user-derived value off it is exactly the defect shape in
 *     `decisions.md` §6.1, where a cached object carried a field the cache-validity
 *     check could not see. The failure mode would be one user's request served with
 *     another's workspace. It is also a category error — a workspace has no
 *     infrastructure, and a `workspaceId` sitting beside `clusterIdentifier` and
 *     `bucketName` will be read as policy by whoever arrives next.
 *
 * So: one producer, one argument. `resolveWorkspaceAccess` and `systemScope` are the
 * only two functions that build one, and the class is exported as a *type* only — from
 * outside this package the constructor is unreachable, so a scope in your hand is always
 * a scope somebody checked.
 *
 * ## What a scope is not
 *
 * It is not an isolation boundary. Tenant isolation is a PostgreSQL role that reaches
 * exactly one database, and it holds whether or not any of this code is correct.
 * Workspace separation is these fields being carried and honoured. Both matter; only one
 * of them survives a bug in a WHERE clause.
 */
import type { Role } from '@bmscore/control-plane';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { ReachableSet } from './reachable.js';

export class WorkspaceScope {
  /**
   * Not `private`, because `resolveWorkspaceAccess` lives in a sibling module. It is not
   * exported as a value from `index.ts` either, so outside this package there is no way
   * to reach it — which is the property that actually matters.
   *
   * @internal
   */
  constructor(
    readonly runtime: TenantRuntime,
    readonly workspaceId: number,
    readonly workspaceKey: string,
    readonly workspaceName: string,
    /** The caller's effective role *in this workspace* — never their organisation role. */
    readonly role: Role,
    readonly reachable: ReachableSet,
  ) {}

  /** Convenience for the many call sites that only want to log or key on the tenant. */
  get tenantId(): string {
    return this.runtime.tenantId;
  }

  get organisationId(): string {
    return this.runtime.organisationId;
  }

  toString(): string {
    return `${this.runtime.organisationId}/${this.workspaceKey}`;
  }
}

/**
 * A scope for work that no user asked for: the worker draining a queue, a scheduled
 * trigger firing, an operator script.
 *
 * The rule, and it is the whole reason this is a separate function rather than a flag:
 * **system paths bypass membership; they never bypass shares.** There is no person to
 * check a membership row against, but a workflow running unattended still writes
 * wherever its steps reach, so it is bound by exactly the same reachable set as a human
 * in that workspace. The `owner` role reflects that nobody is standing behind it to be
 * denied — not that it may reach further.
 *
 * Mirrors `resolveSystemTenantRuntime` in `@bmscore/tenant-runtime`, which makes the
 * same distinction one level up.
 */
export function systemScope(
  runtime: TenantRuntime,
  workspace: { id: number; key: string; name: string },
  reachable: ReachableSet,
): WorkspaceScope {
  return new WorkspaceScope(
    runtime,
    workspace.id,
    workspace.key,
    workspace.name,
    'owner',
    reachable,
  );
}
