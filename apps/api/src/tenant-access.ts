/**
 * The one place a Phase 2 route turns a request into tenant access.
 *
 * Every handler that touches tenant data calls `resolveTenant` first. It layers the
 * role check on top of `tenantResolver.resolve`, which already refuses callers without
 * a membership — so a route cannot reach a `data.*` table without both checks having
 * happened, and neither can be forgotten independently (plan.md line 312).
 */
import type { FastifyRequest } from 'fastify';
import { ForbiddenError } from '@bmscore/shared';
import type { Role } from '@bmscore/control-plane';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import { boundQueryable, type Actor, type MutationContext } from '@bmscore/records';
import {
  getDefaultWorkspace,
  resolveWorkspaceAccess,
  type WorkspaceMutationContext,
  type WorkspaceScope,
} from '@bmscore/workspaces';
import type { AppContext } from './context.js';
import { requireUser } from './plugins/auth.js';

/**
 * plan.md line 725: "Only authorised humans may alter tenant schemas." Members can
 * read and write records; changing what the collections *are* is an admin action.
 */
export const SCHEMA_ROLES: readonly Role[] = ['owner', 'admin'];

export interface TenantAccessContext {
  runtime: TenantRuntime;
  role: Role;
  actor: Actor;
  mutation: MutationContext;
}

export async function resolveTenant(
  context: AppContext,
  request: FastifyRequest,
  organisationId: string,
  allowedRoles?: readonly Role[],
): Promise<TenantAccessContext> {
  const user = requireUser(request);

  // Default `allowStatuses` — anything touching tenant data requires an active tenant.
  const { runtime, role } = await context.tenantResolver.resolve(user.userId, organisationId);

  if (allowedRoles && !allowedRoles.includes(role)) {
    throw new ForbiddenError(`This action requires one of: ${allowedRoles.join(', ')}`);
  }

  const actor: Actor = { type: 'user', id: user.userId };

  return {
    runtime,
    role,
    actor,
    // request.id is the x-request-id header when present, so an audit row can be tied
    // back to the log line that produced it (plan.md §50).
    mutation: { actor, requestId: String(request.id) },
  };
}

/**
 * Roles permitted to administer a workspace's membership.
 *
 * A *workspace* role, not an organisation one. Organisation owners and admins satisfy it
 * anyway, because `effectiveWorkspaceRole` hands them an implied admin role in every
 * workspace — so this widens nothing for them and gates workspace admins correctly.
 */
export const WORKSPACE_ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

export interface WorkspaceAccessContext {
  scope: WorkspaceScope;
  /** The caller's role in the *organisation*, for the few decisions that are org-level. */
  organisationRole: Role;
  actor: Actor;
  mutation: MutationContext;
  /** The same actor, in the shape `@bmscore/workspaces` writes its audit rows with. */
  workspaceMutation: WorkspaceMutationContext;
}

/**
 * The one place a request turns into workspace access.
 *
 * Layered on `resolveTenant` rather than reimplementing any of it, so the organisation
 * membership check cannot be skipped and cannot drift. The ordering is the point:
 *
 *   1. `resolveTenant` — is this person in this organisation, and is its tenant usable?
 *   2. this — may they enter *this workspace* of it, and what can it reach?
 *
 * A cross-*tenant* request therefore still fails at step 1 as a 403, which is what
 * `scripts/verify-tenant-isolation.ts` asserts. An unknown or unreachable *workspace*
 * fails at step 2 as a 404, so a member of one workspace cannot enumerate the others.
 * Reversing the two would turn the isolation failures into 404s and quietly weaken the
 * launch-blocking gate while every test that only checks "it was refused" kept passing.
 *
 * `allowedRoles` is checked against the caller's **workspace** role, mirroring how
 * `resolveTenant` checks the organisation one.
 */
export async function resolveWorkspace(
  context: AppContext,
  request: FastifyRequest,
  organisationId: string,
  workspaceKey: string,
  allowedRoles?: readonly Role[],
): Promise<WorkspaceAccessContext> {
  const user = requireUser(request);

  // Step 1. Organisation membership, unchanged, and still the only thing that turns a
  // browser-supplied organisation id into access.
  const { runtime, role: organisationRole } = await context.tenantResolver.resolve(
    user.userId,
    organisationId,
  );

  // Step 2. The workspace named in the URL is a *request*, resolved server-side.
  const scope = await resolveWorkspaceAccess({
    db: boundQueryable(context.connections, runtime),
    runtime,
    userId: user.userId,
    organisationRole,
    workspaceKey,
  });

  if (allowedRoles && !allowedRoles.includes(scope.role)) {
    throw new ForbiddenError(`This action requires one of: ${allowedRoles.join(', ')}`);
  }

  const actor: Actor = { type: 'user', id: user.userId };
  const requestId = String(request.id);

  return {
    scope,
    organisationRole,
    actor,
    mutation: { actor, requestId },
    workspaceMutation: { actorId: user.userId, requestId },
  };
}

/**
 * Resolves the caller into the tenant's **default** workspace.
 *
 * A deliberate stepping stone, not a permanent seam. Agents, workflows, workflow runs
 * and template installation are not workspace-addressed yet — their routes carry no
 * `:workspaceKey` — but the services beneath them now require a scope. Until those
 * routes gain the segment, they operate on `general`, which is the only workspace a
 * tenant has unless somebody has deliberately created another. Behaviour is therefore
 * unchanged for every tenant that has not.
 *
 * The limitation is real and worth naming: in a tenant that *has* created a second
 * workspace, these routes still see only the default one. That is a visible gap rather
 * than a silent wrong answer, and it closes when each route takes the segment.
 */
export async function resolveDefaultWorkspace(
  context: AppContext,
  request: FastifyRequest,
  organisationId: string,
  allowedRoles?: readonly Role[],
): Promise<WorkspaceAccessContext> {
  const user = requireUser(request);
  const { runtime } = await context.tenantResolver.resolve(user.userId, organisationId);
  const workspace = await getDefaultWorkspace(boundQueryable(context.connections, runtime));

  return resolveWorkspace(context, request, organisationId, workspace.key, allowedRoles);
}
