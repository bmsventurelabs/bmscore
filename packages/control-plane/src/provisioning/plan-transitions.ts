/**
 * Moving a tenant between subscription plans.
 *
 * Two transitions, deliberately asymmetric:
 *
 *   - **Upgrade (shared → dedicated)** moves data. A tenant leaving the shared cluster
 *     needs a cluster of its own, its rows copied into it, and its old database dropped.
 *     That is a multi-step, failure-prone operation, so it runs as a Step Functions
 *     execution and this module only starts it and records intent.
 *   - **Downgrade (paid → free)** moves nothing. It is a single registry patch,
 *     completed synchronously here.
 *
 * Both are plain functions taking a `ControlPlane`, with no HTTP, no auth and no
 * knowledge of who asked. That is the seam: today `scripts/change-tenant-plan.ts` calls
 * them from an operator's shell, and a billing webhook would later call exactly the same
 * functions without either of them changing.
 *
 * There is no cross-organisation admin role in this codebase (roles are
 * `owner`/`admin`/`member`, scoped to one organisation), which is why the caller is a
 * script rather than an API route — see the README.
 */
import { ConflictError, NotFoundError } from '@bmscore/shared';
import type { ControlPlane } from '../control-plane.js';
import { planFor, type PlanKey } from '../plans.js';
import type { TenantRegistryEntry } from '../types.js';

export interface PlanTransitionResult {
  tenant: TenantRegistryEntry;
  /** Present only when the transition handed work to a state machine. */
  executionArn?: string;
}

/**
 * Input the upgrade state machine needs. Assembled here because it is the control plane
 * that knows where the tenant currently lives; the state machine is told, never lookups.
 */
export interface UpgradeToDedicatedInput {
  organisationId: string;
  tenantId: string;
  planKey: PlanKey;
  capacityPolicy: string;
  /** Cluster the tenant is moving off. */
  sourceClusterIdentifier: string;
  /** Host only — the registry stores `host:port`, and the task connects with a host. */
  sourceWriterEndpoint: string;
  sourcePort: number;
  /** The tenant's own credentials, enough to dump everything it owns. */
  sourceSecretArn: string;
  /** The shared cluster's master credentials, needed to drop the database afterwards. */
  sourceMasterSecretArn: string;
  sharedClusterId: string;
  /** Cluster the tenant is moving to; does not exist yet. */
  clusterIdentifier: string;
  writerIdentifier: string;
  databaseName: string;
  stage: string;
}

export interface StartUpgradeExecution {
  (input: UpgradeToDedicatedInput): Promise<string | undefined>;
}

export interface UpgradeToDedicatedOptions {
  /** Target plan. Must be a `dedicated` plan; defaults to `pro`. */
  planKey?: PlanKey;
  stage: string;
  /**
   * Starts the actual migration. Injected rather than imported so this package stays
   * free of an SFN dependency and so tests can drive the whole transition without AWS.
   */
  startExecution: StartUpgradeExecution;
  clusterIdentifier: string;
  writerIdentifier: string;
  now?: () => Date;
}

/**
 * Moves a tenant off the shared cluster onto one of its own.
 *
 * The tenant is set `suspended` before anything is copied. This is the first real use of
 * a status that has existed unused since Phase 1, and it is exactly what it was reserved
 * for: `getTenantRuntime` refuses a non-`active` tenant, so suspending it stops the API
 * and the worker writing to the source database while `pg_dump` is reading it. Without
 * that, a write landing after the dump starts is simply lost — the tenant is told it
 * saved, and the row is not in the new cluster.
 *
 * The trade is a visible outage for that tenant across the cutover. Avoiding it means
 * logical replication and a cutover window, which is a different and much larger piece
 * of work; with no production tenants yet, a brief refusal is the right price.
 */
export async function upgradeToDedicated(
  controlPlane: ControlPlane,
  organisationId: string,
  options: UpgradeToDedicatedOptions,
): Promise<PlanTransitionResult> {
  const timestamp = (options.now?.() ?? new Date()).toISOString();
  const planKey = options.planKey ?? 'pro';
  const plan = planFor(planKey);

  if (plan.infraMode !== 'dedicated') {
    throw new ConflictError(
      `Plan '${planKey}' is a shared plan; upgradeToDedicated needs a dedicated one.`,
    );
  }

  const tenant = await controlPlane.tenantRegistry.get(organisationId);
  if (!tenant) throw new NotFoundError(`No tenant registered for organisation ${organisationId}`);

  if (tenant.infra_mode !== 'shared') {
    throw new ConflictError(
      `Tenant ${organisationId} is already on dedicated infrastructure; nothing to migrate.`,
    );
  }
  // `active` specifically, not "not deleted": a tenant still provisioning has no data to
  // copy and no stable endpoint, and a failed one should be repaired before being moved.
  if (tenant.status !== 'active') {
    throw new ConflictError(
      `Tenant ${organisationId} is '${tenant.status}'; only an active tenant can be upgraded.`,
    );
  }
  if (!tenant.writer_endpoint || !tenant.runtime_secret_arn || !tenant.shared_cluster_id) {
    throw new ConflictError(
      `Tenant ${organisationId} is marked active but has no usable source connection details.`,
    );
  }

  // Read the shared cluster before suspending: the migration needs its master
  // credentials to drop the tenant's database at the end, and discovering they are
  // missing *after* taking the tenant offline would strand it suspended.
  const sharedCluster = await controlPlane.sharedClusters.requireReady(tenant.shared_cluster_id);

  // The registry stores `host:port`; the task connects with a host.
  const [sourceHost, sourcePort] = splitEndpoint(tenant.writer_endpoint);

  // Suspend first, then start the migration. The other order lets a write slip in
  // between the dump starting and the tenant being closed for business.
  const suspended = await controlPlane.tenantRegistry.patch(
    organisationId,
    { status: 'suspended' },
    timestamp,
  );

  try {
    const executionArn = await options.startExecution({
      organisationId,
      tenantId: tenant.tenant_id,
      planKey,
      capacityPolicy: plan.capacityPolicy,
      sourceClusterIdentifier: tenant.cluster_identifier,
      sourceWriterEndpoint: sourceHost,
      sourcePort,
      sourceSecretArn: tenant.runtime_secret_arn,
      sourceMasterSecretArn: sharedCluster.master_secret_arn,
      sharedClusterId: tenant.shared_cluster_id,
      clusterIdentifier: options.clusterIdentifier,
      writerIdentifier: options.writerIdentifier,
      databaseName: tenant.database_name,
      stage: options.stage,
    });

    return { tenant: suspended, ...(executionArn ? { executionArn } : {}) };
  } catch (error) {
    // Nothing has been copied and no cluster exists yet, so the tenant is exactly as it
    // was — put it back rather than leaving it suspended over a failure to *start*.
    await controlPlane.tenantRegistry.patch(organisationId, { status: 'active' });
    throw error;
  }
}

/**
 * Records that a tenant has finished moving to its own cluster.
 *
 * Called by the migration task once the data is in place, and separated from
 * `upgradeToDedicated` because the two run in different processes minutes apart. This is
 * the write that actually flips the tenant over: `TenantConnectionManager` keys its pool
 * cache on the secret ARN, so changing `runtime_secret_arn` here is what makes the next
 * request open a pool against the new cluster rather than reuse the old one.
 */
export interface CompleteUpgradeInput {
  clusterIdentifier: string;
  clusterArn: string;
  writerEndpoint: string;
  runtimeSecretArn: string;
  engineVersion: string;
  planKey: PlanKey;
  capacityPolicy: TenantRegistryEntry['capacity_policy'];
  sharedClusterId: string;
}

export async function completeUpgradeToDedicated(
  controlPlane: ControlPlane,
  organisationId: string,
  input: CompleteUpgradeInput,
  now: () => Date = () => new Date(),
): Promise<TenantRegistryEntry> {
  const timestamp = now().toISOString();

  const tenant = await controlPlane.tenantRegistry.patch(
    organisationId,
    {
      cluster_identifier: input.clusterIdentifier,
      cluster_arn: input.clusterArn,
      writer_endpoint: input.writerEndpoint,
      runtime_secret_arn: input.runtimeSecretArn,
      engine_version: input.engineVersion,
      infra_mode: 'dedicated',
      plan_key: input.planKey,
      plan_status: 'active',
      capacity_policy: input.capacityPolicy,
      status: 'active',
    },
    timestamp,
  );

  // The attribute has to be removed, not blanked: `shared_cluster_id` still present on a
  // now-dedicated tenant would keep it counted against a cluster it no longer occupies.
  const cleaned = await controlPlane.tenantRegistry.removeAttributes(
    organisationId,
    ['shared_cluster_id'],
    timestamp,
  );

  await controlPlane.sharedClusters
    .adjustTenantCount(input.sharedClusterId, -1, timestamp)
    // Occupancy is advisory; a tenant that has successfully moved must not be reported
    // as failed because a counter could not be decremented.
    .catch(() => undefined);

  return cleaned ?? tenant;
}

/**
 * Moves a tenant to the free plan without touching its infrastructure.
 *
 * **This deliberately leaves a paid tenant's dedicated Aurora cluster running.** A
 * non-payer therefore keeps costing what they cost before, which is a real and knowing
 * trade: the alternative is migrating them onto the shared cluster at the moment their
 * payment fails, and a failed payment is frequently a card expiring rather than a
 * decision to leave. Moving data on that signal risks an outage for someone who is about
 * to pay. `plan_status: 'downgraded'` is what makes these tenants findable, so reclaiming
 * their infrastructure later is a deliberate operator action against a known list.
 *
 * Nothing here enforces a free tenant's limits — `TenantExecutionPolicy` (plan.md §38)
 * still does not exist. This records plan state; it is not a quota system.
 */
/**
 * Splits a registry `writer_endpoint` into host and port.
 *
 * Mirrors `TenantConnectionManager`'s own `splitEndpoint` rather than importing it —
 * `@bmscore/control-plane` does not depend on `@bmscore/tenant-db`, and inverting that
 * to share six lines would make the control plane depend on the data plane.
 */
function splitEndpoint(endpoint: string): [string, number] {
  const separator = endpoint.lastIndexOf(':');
  if (separator === -1) return [endpoint, 5432];
  const port = Number(endpoint.slice(separator + 1));
  if (!Number.isInteger(port)) return [endpoint, 5432];
  return [endpoint.slice(0, separator), port];
}

export async function downgradeToFree(
  controlPlane: ControlPlane,
  organisationId: string,
  now: () => Date = () => new Date(),
): Promise<PlanTransitionResult> {
  const tenant = await controlPlane.tenantRegistry.get(organisationId);
  if (!tenant) throw new NotFoundError(`No tenant registered for organisation ${organisationId}`);

  if (tenant.plan_key === 'free') {
    // Idempotent rather than an error: a billing system retrying a failed-payment
    // notification must not turn a successful downgrade into a 409.
    return { tenant };
  }

  const patched = await controlPlane.tenantRegistry.patch(
    organisationId,
    { plan_key: 'free', plan_status: 'downgraded' },
    now().toISOString(),
  );

  return { tenant: patched };
}
