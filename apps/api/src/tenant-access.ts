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
import type { Actor, MutationContext } from '@bmscore/records';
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
