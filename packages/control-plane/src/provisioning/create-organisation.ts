/**
 * Creates an organisation and stakes out its tenant data plane (plan.md §9).
 *
 * Writes, in order: the organisation, the creator's `owner` membership, a
 * `provisioning` Tenant Registry row, and a provisioning job. Only after those are
 * durable does the caller start the Step Functions execution — so a crash between
 * the two leaves a visible `provisioning` tenant and a job row to resume from,
 * rather than an orphaned Aurora cluster nobody records.
 *
 * Every physical name is derived deterministically from the organisation id, which
 * is what makes a replayed workflow re-use the same cluster instead of creating a
 * second one (line 412).
 *
 * The plan chosen here decides *placement* — whether the tenant gets its own Aurora
 * cluster or a database on the shared one. A `dedicated` tenant is created exactly as it
 * was before plans existed: the cluster does not exist yet, so every physical attribute
 * is left absent for the state machine to fill in. A `shared` tenant is the opposite —
 * its cluster is already running, so the connection details are known here and written
 * immediately, and there is nothing for the state machine to wait for.
 */
import {
  newId,
  tenantBucketName,
  tenantClusterIdentifier,
  tenantDatabaseName,
} from '@bmscore/shared';
import type { ControlPlane } from '../control-plane.js';
import { DEFAULT_PLAN_KEY, initialPlanStatus, planFor, type PlanKey } from '../plans.js';
import { DEFAULT_SHARED_CLUSTER_ID } from '../repositories/shared-clusters.repository.js';
import type {
  CapacityPolicy,
  Membership,
  Organisation,
  ProvisioningJob,
  TenantRegistryEntry,
} from '../types.js';

export interface CreateOrganisationInput {
  name: string;
  /** Cognito `sub` of the creating user; becomes the organisation owner. */
  userId: string;
  email?: string;
  stage: string;
  awsRegion: string;
  /**
   * Which subscription plan, and therefore whether this tenant lands on its own Aurora
   * cluster or the shared one. Defaults to `pro` — a dedicated plan — so that callers
   * predating plans keep creating exactly the tenants they used to.
   */
  planKey?: PlanKey;
  /**
   * Overrides the plan's own capacity policy (plan.md §10). Only meaningful for
   * `dedicated` plans: a shared tenant does not size anything, because the shared
   * cluster's capacity belongs to the cluster and not to any tenant on it.
   */
  capacityPolicy?: CapacityPolicy;
  /** Which shared cluster to place a shared-plan tenant on. Ignored when dedicated. */
  sharedClusterId?: string;
  cellId?: string;
  now?: () => Date;
  newId?: () => string;
}

export interface CreateOrganisationResult {
  organisation: Organisation;
  membership: Membership;
  tenant: TenantRegistryEntry;
  job: ProvisioningJob;
}

export async function createOrganisationWithTenant(
  controlPlane: ControlPlane,
  input: CreateOrganisationInput,
): Promise<CreateOrganisationResult> {
  const generateId = input.newId ?? newId;
  const timestamp = (input.now?.() ?? new Date()).toISOString();

  const organisationId = generateId();
  const tenantId = generateId();
  const provisioningJobId = generateId();

  const planKey = input.planKey ?? DEFAULT_PLAN_KEY;
  const plan = planFor(planKey);

  const organisation: Organisation = {
    organisation_id: organisationId,
    name: input.name,
    created_by: input.userId,
    created_at: timestamp,
    updated_at: timestamp,
    // Every flag off. A tenant created before a feature existed must not be the
    // one that finds its half-built screen.
    features: {},
    branding: {},
  };

  const membership: Membership = {
    user_id: input.userId,
    organisation_id: organisationId,
    role: 'owner',
    ...(input.email ? { email: input.email } : {}),
    created_at: timestamp,
    updated_at: timestamp,
  };

  // Placement. The shared branch reads a cluster that must already be running and
  // ready; `requireReady` throws with a specific reason rather than letting a tenant be
  // written pointing at a cluster it can never reach.
  const placement =
    plan.infraMode === 'shared'
      ? await sharedPlacement(controlPlane, input)
      : dedicatedPlacement(input, organisationId);

  const tenant: TenantRegistryEntry = {
    tenant_id: tenantId,
    organisation_id: organisationId,
    aws_region: input.awsRegion,
    database_name: tenantDatabaseName(organisationId),
    s3_bucket: tenantBucketName(input.stage, organisationId),
    capacity_policy: input.capacityPolicy ?? plan.capacityPolicy,
    infra_mode: plan.infraMode,
    plan_key: planKey,
    plan_status: initialPlanStatus(planKey),
    schema_version: 0,
    status: 'provisioning',
    cell_id: input.cellId ?? 'default',
    created_at: timestamp,
    updated_at: timestamp,
    ...placement,
  };

  const job: ProvisioningJob = {
    provisioning_job_id: provisioningJobId,
    organisation_id: organisationId,
    tenant_id: tenantId,
    current_step: 'created',
    resource_ids: {},
    attempt: 1,
    created_at: timestamp,
    updated_at: timestamp,
  };

  // Conditional writes on the first two make a duplicated call fail rather than
  // overwrite an existing organisation.
  await controlPlane.organisations.create(organisation);
  await controlPlane.tenantRegistry.create(tenant);
  await controlPlane.memberships.put(membership);
  await controlPlane.provisioningJobs.put(job);

  // Occupancy is bumped only after the registry write succeeds, so a conflicting
  // organisation id cannot inflate the count for a tenant that was never created — and
  // best-effort, because the count is advisory. The organisation exists by this point;
  // failing the call over a counter would report a created tenant as a failure and
  // invite a retry that then conflicts on the organisation id.
  if (tenant.shared_cluster_id) {
    await controlPlane.sharedClusters
      .adjustTenantCount(tenant.shared_cluster_id, 1, timestamp)
      .catch(() => undefined);
  }

  return { organisation, membership, tenant, job };
}

/**
 * Where a tenant's database will live.
 *
 * `cluster_identifier` is required because every tenant knows its cluster's *name* from
 * the moment it is created — derived for a dedicated tenant, read for a shared one. The
 * rest is optional because only the shared path knows it: a dedicated tenant's endpoint
 * and engine version do not exist until the state machine has built the cluster.
 */
type TenantPlacement = Pick<TenantRegistryEntry, 'cluster_identifier'> &
  Partial<
    Pick<
      TenantRegistryEntry,
      'cluster_arn' | 'writer_endpoint' | 'engine_version' | 'shared_cluster_id'
    >
  >;

/** Physical attributes of a tenant whose cluster does not exist yet. Unchanged from Phase 1. */
function dedicatedPlacement(
  input: CreateOrganisationInput,
  organisationId: string,
): TenantPlacement {
  return {
    cluster_identifier: tenantClusterIdentifier(input.stage, organisationId),
  };
}

/**
 * Physical attributes of a tenant joining a cluster that is already up.
 *
 * Writing `cluster_arn`, `writer_endpoint` and `engine_version` now — rather than
 * leaving them for the state machine as the dedicated path does — is the whole
 * difference between the two flows. There is no cluster to create, no `available` to
 * wait for and no engine version to discover, so the shared branch of the state machine
 * has nothing to do but hand these to the migration task.
 */
async function sharedPlacement(
  controlPlane: ControlPlane,
  input: CreateOrganisationInput,
): Promise<TenantPlacement> {
  const sharedClusterId = input.sharedClusterId ?? DEFAULT_SHARED_CLUSTER_ID;
  const cluster = await controlPlane.sharedClusters.requireReady(sharedClusterId);

  return {
    cluster_identifier: cluster.cluster_identifier,
    cluster_arn: cluster.cluster_arn,
    // `host:port`, which is the form the registry uses everywhere and
    // `TenantConnectionManager.splitEndpoint` expects. The shared-cluster row keeps host
    // and port apart because the provisioning task needs the bare host to connect with.
    writer_endpoint: `${cluster.writer_endpoint}:${cluster.port}`,
    engine_version: cluster.engine_version,
    shared_cluster_id: sharedClusterId,
  };
}
