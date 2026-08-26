/**
 * The role ordering.
 *
 * Three fixed roles, ordered by privilege. `decisions.md` §4 rules out "complex custom
 * RBAC", so this stays a total order rather than a permission matrix — and it stays one
 * even now that workspaces have members, because a workspace role is the *same* three
 * names applied to a narrower scope, not a second dimension.
 *
 * These live beside the `Role` type rather than in `@bmscore/auth` because ranking roles
 * is a fact about the role vocabulary, not about authentication: nothing here verifies a
 * token or knows what Cognito is. `@bmscore/auth` re-exports them, so callers that
 * reached them there still work, and packages that need only the comparison — workspaces,
 * and everything downstream of it — do not have to depend on a JWT library to get it.
 */
import { ForbiddenError } from '@bmscore/shared';
import type { Role } from './types.js';

const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };

export function hasAtLeastRole(actual: Role, required: Role): boolean {
  return RANK[actual] >= RANK[required];
}

export function assertRole(actual: Role, required: Role): void {
  if (!hasAtLeastRole(actual, required)) {
    throw new ForbiddenError(`Requires ${required} role`);
  }
}

/** Roles permitted to change organisation-level settings and membership. */
export function canAdministerOrganisation(role: Role): boolean {
  return hasAtLeastRole(role, 'admin');
}
