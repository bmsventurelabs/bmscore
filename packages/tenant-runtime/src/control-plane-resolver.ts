/**
 * Control-plane backed tenant resolution — the production implementation of
 * plan.md §7's flow:
 *
 *     authenticated request → resolve membership → organisation → TenantRuntime
 *
 * Security posture: this resolver fails closed at every step, and deliberately
 * returns the same generic error for "no such organisation" and "not a member".
 * Distinguishing them would let a caller enumerate which organisation ids exist,
 * which is the first half of the attack plan.md line 2081 forbids
 * ("Tenant A cannot resolve Tenant B runtime").
 */
import type { ControlPlane, TenantRegistryEntry, TenantStatus } from '@bmscore/control-plane';
import { TenantAccessDeniedError, TenantNotReadyError, type Logger } from '@bmscore/shared';
import type {
  ResolveOptions,
  TenantAccess,
  TenantRuntime,
  TenantRuntimeResolver,
} from './types.js';

const DEFAULT_ALLOWED_STATUSES: readonly TenantStatus[] = ['active'];

export interface ControlPlaneResolverOptions {
  logger?: Logger;
}

export class ControlPlaneTenantRuntimeResolver implements TenantRuntimeResolver {
  constructor(
    private readonly controlPlane: ControlPlane,
    private readonly options: ControlPlaneResolverOptions = {},
  ) {}

  async resolve(
    userId: string,
    organisationId: string,
    options: ResolveOptions = {},
  ): Promise<TenantAccess> {
    const allowStatuses = options.allowStatuses ?? DEFAULT_ALLOWED_STATUSES;

    // 1. Membership is the authorization gate. A browser-supplied organisation id is
    //    never proof of anything until it appears here (plan.md line 328).
    const membership = await this.controlPlane.memberships.getMembership(userId, organisationId);
    if (!membership) {
      this.options.logger?.warn('tenant resolution denied: no membership', {
        user_id: userId,
        organisation_id: organisationId,
      });
      throw new TenantAccessDeniedError();
    }

    // 2. Only now may we look at the tenant's infrastructure.
    const entry = await this.controlPlane.tenantRegistry.get(organisationId);
    if (!entry) {
      this.options.logger?.error('membership exists but tenant registry entry is missing', {
        user_id: userId,
        organisation_id: organisationId,
      });
      throw new TenantAccessDeniedError();
    }

    if (!allowStatuses.includes(entry.status)) {
      throw new TenantNotReadyError(entry.status);
    }

    return { runtime: toTenantRuntime(entry), role: membership.role };
  }
}

/**
 * Projects a registry row onto the runtime shape.
 *
 * A row that reached `active` without its physical attributes is a provisioning bug;
 * we refuse to hand back a runtime with blank endpoints rather than let it surface
 * later as a confusing connection failure.
 */
export function toTenantRuntime(entry: TenantRegistryEntry): TenantRuntime {
  if (entry.status === 'active') {
    const missing = (
      [
        ['writer_endpoint', entry.writer_endpoint],
        ['runtime_secret_arn', entry.runtime_secret_arn],
      ] as const
    )
      .filter(([, value]) => !value)
      .map(([field]) => field);

    if (missing.length > 0) {
      throw new Error(
        `Tenant registry entry for ${entry.organisation_id} is active but missing: ${missing.join(', ')}`,
      );
    }
  }

  return {
    tenantId: entry.tenant_id,
    organisationId: entry.organisation_id,
    clusterIdentifier: entry.cluster_identifier,
    writerEndpoint: entry.writer_endpoint ?? '',
    databaseName: entry.database_name,
    secretArn: entry.runtime_secret_arn ?? '',
    bucketName: entry.s3_bucket,
    schemaVersion: entry.schema_version,
    capacityPolicy: entry.capacity_policy,
    infraMode: entry.infra_mode,
    planKey: entry.plan_key,
    planStatus: entry.plan_status,
    awsRegion: entry.aws_region,
    status: entry.status,
  };
}
