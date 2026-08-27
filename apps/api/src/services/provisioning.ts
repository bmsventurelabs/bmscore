/**
 * Starts the tenant provisioning state machine (plan.md §9).
 *
 * The execution name is derived from the provisioning job id, and Step Functions
 * rejects a duplicate execution name outright. That is the outermost of three
 * idempotency layers — the others being the conditional Tenant Registry write and
 * the per-resource existence checks inside each step — so a retried "create
 * organisation" cannot produce a second Aurora cluster (line 412).
 */
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import type { CreateOrganisationResult, InfraMode } from '@bmscore/control-plane';
import { isLocalMode, optionalEnv, tenantWriterIdentifier } from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { provisionSharedTenantLocally } from './provision-shared-locally.js';

let cachedClient: SFNClient | undefined;

function sfnClient(region: string): SFNClient {
  cachedClient ??= new SFNClient({ region });
  return cachedClient;
}

/**
 * Reads the cluster a shared tenant was just placed on.
 *
 * `createOrganisationWithTenant` has already validated it through `requireReady` — this
 * is the same row, re-read for the master secret ARN, which the registry deliberately
 * does not carry (a tenant has no business holding its cluster's master credential
 * reference).
 */
async function resolveSharedCluster(
  context: AppContext,
  sharedClusterId: string | undefined,
): Promise<NonNullable<ProvisioningInput['sharedCluster']>> {
  if (!sharedClusterId) {
    throw new Error('Tenant is on shared infrastructure but names no shared cluster');
  }
  const cluster = await context.controlPlane.sharedClusters.requireReady(sharedClusterId);
  return {
    // Host only. The migration task connects with it, and the registry's `host:port`
    // form is assembled separately by whoever writes the registry.
    writerEndpoint: cluster.writer_endpoint,
    clusterArn: cluster.cluster_arn,
    masterSecretArn: cluster.master_secret_arn,
    engineVersion: cluster.engine_version,
  };
}

export interface ProvisioningInput {
  organisationId: string;
  tenantId: string;
  provisioningJobId: string;
  stage: string;
  clusterIdentifier: string;
  /** Derived here rather than in the state machine, which cannot build strings well. */
  writerIdentifier: string;
  databaseName: string;
  bucketName: string;
  capacityPolicy: string;
  /**
   * Selects the branch at the top of the state machine. `dedicated` takes the original
   * build-a-cluster path; `shared` skips straight to the migration task using
   * `sharedCluster` below.
   */
  infraMode: InfraMode;
  /**
   * Connection details for the cluster a shared tenant is joining. Present only when
   * `infraMode` is `shared`, and resolved here rather than in the state machine because
   * the control plane already read them to write the registry row — looking them up
   * again mid-execution would be a second source of truth for the same fact.
   */
  sharedCluster?: {
    writerEndpoint: string;
    clusterArn: string;
    masterSecretArn: string;
    engineVersion: string;
  };
}

export async function startTenantProvisioning(
  context: AppContext,
  result: CreateOrganisationResult,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const { tenant } = result;

  const input: ProvisioningInput = {
    organisationId: result.organisation.organisation_id,
    tenantId: tenant.tenant_id,
    provisioningJobId: result.job.provisioning_job_id,
    stage: context.stage,
    clusterIdentifier: tenant.cluster_identifier,
    writerIdentifier: tenantWriterIdentifier(context.stage, result.organisation.organisation_id),
    databaseName: tenant.database_name,
    bucketName: tenant.s3_bucket,
    capacityPolicy: tenant.capacity_policy,
    infraMode: tenant.infra_mode,
    ...(tenant.infra_mode === 'shared'
      ? { sharedCluster: await resolveSharedCluster(context, tenant.shared_cluster_id) }
      : {}),
  };

  const stateMachineArn = context.provisioningStateMachineArn;
  if (!stateMachineArn) {
    if (isLocalMode(env)) {
      if (tenant.infra_mode === 'shared') {
        // A shared tenant needs no cluster built — its cluster is the Docker Postgres
        // already running — so the remaining work is doable right here. See
        // `provision-shared-locally.ts` for why this is not the same situation as a
        // dedicated tenant.
        await provisionSharedTenantLocally(context, result, env);
        return undefined;
      }

      // Local development does not run Step Functions or create Aurora clusters
      // (plan.md §53). `pnpm dev:seed-tenant` performs the equivalent work directly
      // against Docker Postgres; the tenant simply stays `provisioning` until it does.
      context.logger.warn('no provisioning state machine configured; tenant left provisioning', {
        organisation_id: input.organisationId,
      });
      return undefined;
    }
    throw new Error('TENANT_PROVISIONING_STATE_MACHINE_ARN is not configured');
  }

  const client = sfnClient(optionalEnv('AWS_REGION', context.region, env));
  const execution = await client.send(
    new StartExecutionCommand({
      stateMachineArn,
      name: `provision-${input.provisioningJobId}`,
      input: JSON.stringify(input),
    }),
  );

  if (execution.executionArn) {
    await context.controlPlane.provisioningJobs.recordResourceIds(input.provisioningJobId, {
      execution_arn: execution.executionArn,
    });
  }

  return execution.executionArn;
}
