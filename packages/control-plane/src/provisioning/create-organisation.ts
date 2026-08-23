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
 */
import {
  newId,
  tenantBucketName,
  tenantClusterIdentifier,
  tenantDatabaseName,
} from '@bmscore/shared';
import type { ControlPlane } from '../control-plane.js';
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
  /** plan.md §10 — every Phase 1 tenant uses `standard` until load testing informs the tiers. */
  capacityPolicy?: CapacityPolicy;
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

  const organisation: Organisation = {
    organisation_id: organisationId,
    name: input.name,
    created_by: input.userId,
    created_at: timestamp,
    updated_at: timestamp,
  };

  const membership: Membership = {
    user_id: input.userId,
    organisation_id: organisationId,
    role: 'owner',
    ...(input.email ? { email: input.email } : {}),
    created_at: timestamp,
    updated_at: timestamp,
  };

  const tenant: TenantRegistryEntry = {
    tenant_id: tenantId,
    organisation_id: organisationId,
    aws_region: input.awsRegion,
    cluster_identifier: tenantClusterIdentifier(input.stage, organisationId),
    database_name: tenantDatabaseName(organisationId),
    s3_bucket: tenantBucketName(input.stage, organisationId),
    capacity_policy: input.capacityPolicy ?? 'standard',
    schema_version: 0,
    status: 'provisioning',
    cell_id: input.cellId ?? 'default',
    created_at: timestamp,
    updated_at: timestamp,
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

  return { organisation, membership, tenant, job };
}
