/**
 * TenantRuntime — the single description of where one tenant's infrastructure lives
 * (plan.md §7, lines 287-329).
 */
import type { CapacityPolicy, Role, TenantStatus } from '@bmscore/control-plane';

export interface TenantRuntime {
  tenantId: string;
  organisationId: string;

  clusterIdentifier: string;
  writerEndpoint: string;

  databaseName: string;
  /**
   * Secrets Manager ARN for the tenant's application credentials, or a `local://`
   * URI in development. Callers pass this to the credentials provider; the password
   * itself never travels with the runtime and never reaches the browser
   * (plan.md line 2093).
   */
  secretArn: string;
  bucketName: string;

  schemaVersion: number;
  capacityPolicy: CapacityPolicy;

  awsRegion: string;
  status: TenantStatus;
}

/** Membership context established alongside the runtime, for role checks by callers. */
export interface TenantAccess {
  runtime: TenantRuntime;
  role: Role;
}

export interface ResolveOptions {
  /**
   * Statuses the caller can tolerate. Defaults to `['active']`.
   *
   * The organisation-creation and status-polling paths pass `['provisioning', 'active', ...]`
   * because they legitimately need to observe a tenant that has no usable data plane yet.
   * Anything touching tenant data must use the default.
   */
  allowStatuses?: readonly TenantStatus[];
}

/**
 * The one place that turns (authenticated user, requested organisation) into tenant
 * infrastructure. plan.md line 312: "Never duplicate tenant-resolution logic
 * throughout API routes or agents."
 */
export interface TenantRuntimeResolver {
  /** Throws TenantAccessDeniedError unless the user holds a membership. */
  resolve(userId: string, organisationId: string, options?: ResolveOptions): Promise<TenantAccess>;
}
