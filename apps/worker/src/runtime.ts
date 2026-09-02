/**
 * Resolving a tenant runtime for unattended work.
 *
 * Lifted out of `handlers.ts` so the channel handler can use it without importing that
 * module — which would close a cycle, because the dispatch in `handlers.ts` imports the
 * channel handler.
 *
 * `resolveSystemTenantRuntime` rather than the request-path resolver, and the distinction
 * is load-bearing: it skips the membership check because there is nobody to check, and its
 * own header states that nothing in `apps/api`'s request path should ever import it.
 */
import type { ControlPlane } from '@bmscore/control-plane';
import { resolveSystemTenantRuntime, type TenantRuntime } from '@bmscore/tenant-runtime';

export function runtimeFor(
  controlPlane: ControlPlane,
  organisationId: string,
): Promise<TenantRuntime> {
  return resolveSystemTenantRuntime(controlPlane, organisationId);
}
