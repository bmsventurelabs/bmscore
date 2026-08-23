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
import type { CreateOrganisationResult } from '@bmscore/control-plane';
import { isLocalMode, optionalEnv, tenantWriterIdentifier } from '@bmscore/shared';
import type { AppContext } from '../context.js';

let cachedClient: SFNClient | undefined;

function sfnClient(region: string): SFNClient {
  cachedClient ??= new SFNClient({ region });
  return cachedClient;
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
}

export async function startTenantProvisioning(
  context: AppContext,
  result: CreateOrganisationResult,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const input: ProvisioningInput = {
    organisationId: result.organisation.organisation_id,
    tenantId: result.tenant.tenant_id,
    provisioningJobId: result.job.provisioning_job_id,
    stage: context.stage,
    clusterIdentifier: result.tenant.cluster_identifier,
    writerIdentifier: tenantWriterIdentifier(context.stage, result.organisation.organisation_id),
    databaseName: result.tenant.database_name,
    bucketName: result.tenant.s3_bucket,
    capacityPolicy: result.tenant.capacity_policy,
  };

  const stateMachineArn = context.provisioningStateMachineArn;
  if (!stateMachineArn) {
    if (isLocalMode(env)) {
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
