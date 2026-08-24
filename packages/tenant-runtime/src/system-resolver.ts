/**
 * Tenant resolution for platform-initiated work.
 *
 * `ControlPlaneTenantRuntimeResolver` gates every resolution on a membership, because
 * plan.md line 328 is emphatic that a browser-supplied organisation id proves nothing.
 * That gate cannot apply here: the worker acts on events the platform itself produced —
 * an outbox relay, a schedule firing, an approval resuming — and there is no user whose
 * membership could be checked.
 *
 * So this exists as its own named function rather than as an option on the resolver.
 * A `skipMembershipCheck: true` flag would be one autocomplete away from an API route,
 * and would turn the platform's central authorization gate into something a caller can
 * ask to have removed. Nothing in `apps/api`'s request path should ever import this.
 *
 * The isolation guarantee is unchanged: the organisation id here comes from a queue
 * message the platform wrote, and it still resolves to exactly one tenant's registry
 * entry, one database and one bucket.
 */
import type { ControlPlane } from '@bmscore/control-plane';
import { TenantNotReadyError, NotFoundError } from '@bmscore/shared';
import { toTenantRuntime } from './control-plane-resolver.js';
import type { TenantRuntime } from './types.js';

export async function resolveSystemTenantRuntime(
  controlPlane: ControlPlane,
  organisationId: string,
): Promise<TenantRuntime> {
  const entry = await controlPlane.tenantRegistry.get(organisationId);
  if (!entry) {
    throw new NotFoundError(`No tenant registry entry for organisation ${organisationId}`);
  }

  // Background work on a suspended or half-provisioned tenant is not merely useless —
  // it would open connections to a database that may be mid-migration.
  if (entry.status !== 'active') {
    throw new TenantNotReadyError(entry.status);
  }

  return toTenantRuntime(entry);
}
