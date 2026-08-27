/**
 * Workspaces — department-sized containers inside one tenant.
 *
 * **A workspace is an authorisation boundary, not an isolation boundary.** Tenant
 * isolation is a PostgreSQL role that reaches exactly one database, and it holds whether
 * or not any of this code is correct. Workspace separation is this package being used:
 * a `workspace_id` predicate that every query has to carry. Both matter; only one of them
 * survives a mistake in a WHERE clause. Nothing here changes what
 * `pnpm verify:isolation` asserts.
 *
 * Note what is *not* exported as a value: `WorkspaceScope`. The type is public so it can
 * appear in signatures, but the constructor is not reachable from outside this package,
 * so the only ways to obtain one are `resolveWorkspaceAccess` — which checks membership —
 * and `systemScope`, which is explicit about being unattended. A scope in your hand is
 * therefore always a scope somebody checked.
 */
export type { WorkspaceScope } from './scope.js';
export { systemScope } from './scope.js';

export { resolveWorkspaceAccess, effectiveWorkspaceRole } from './resolve.js';
export type { ResolveWorkspaceInput } from './resolve.js';

export { ReachableSet, loadReachableSet, resolveByKey, SHARE_ACTIONS } from './reachable.js';
export type {
  AccessCeiling,
  KeyedResource,
  OwnedResource,
  ShareAction,
  ShareGrant,
} from './reachable.js';

export {
  createWorkspace,
  getDefaultWorkspace,
  getWorkspaceById,
  getWorkspaceByKey,
  listAllWorkspaces,
  listWorkspacesForUser,
  renameWorkspace,
  resolveSystemScope,
  writeWorkspaceAudit,
} from './workspace-service.js';
export type { CreateWorkspaceInput, RenameWorkspaceInput } from './workspace-service.js';

export { listMembers, putMember, removeMember } from './members.js';
export type { WorkspaceMember } from './members.js';

export { grantShare, listShares, revokeShare } from './shares.js';
export type { CollectionShare, GrantShareInput } from './shares.js';

export { toWorkspaceId } from './types.js';
export type { Queryable, WorkspaceMutationContext, WorkspaceSummary } from './types.js';

export { makeTestScope } from './test-fixtures.js';
export type { TestScopeOverrides } from './test-fixtures.js';
