/**
 * Role helpers (plan.md §8, lines 348-354).
 *
 * Three fixed roles, ordered by privilege. plan.md §55 rules out "complex custom
 * RBAC" for the MVP, so this stays a total order rather than a permission matrix.
 */
import { ForbiddenError } from '@bmscore/shared';
import type { Role } from '@bmscore/control-plane';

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
