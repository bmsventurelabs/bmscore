/**
 * One-shot ECS provisioning task (plan.md §9, line 408).
 *
 * Runs inside the VPC because Aurora is not publicly reachable (plan.md line 2097),
 * and as a container rather than a Lambda because it needs a native PostgreSQL
 * connection and a migration runner with no execution-time ceiling.
 *
 * Exits non-zero on failure so Step Functions sees the task fail and applies its
 * retry policy.
 */
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ControlPlane } from '@bmscore/control-plane';
import { createLogger } from '@bmscore/shared';
import { readTaskInput } from './config.js';
import { provisionTenantDatabase } from './provision-database.js';

async function main(): Promise<void> {
  const input = readTaskInput();
  const logger = createLogger({
    service: 'provisioning-task',
    organisation_id: input.organisationId,
    provisioning_job_id: input.provisioningJobId,
  });

  logger.info('starting tenant database provisioning', { database_name: input.databaseName });

  const controlPlane = ControlPlane.fromEnv();
  const secrets = new SecretsManagerClient({ region: input.awsRegion });

  await controlPlane.provisioningJobs.setStep(input.provisioningJobId, 'creating_app_role');

  try {
    const result = await provisionTenantDatabase(input, { secrets, logger });

    await controlPlane.provisioningJobs.setStep(input.provisioningJobId, 'running_migrations');

    // Recording the secret ARN and schema version here — rather than in the state
    // machine — keeps the registry consistent with what actually ran on the database.
    await controlPlane.tenantRegistry.patch(input.organisationId, {
      runtime_secret_arn: result.appSecretArn,
      schema_version: result.schemaVersion,
      writer_endpoint: `${input.writerEndpoint}:${input.port}`,
    });

    await controlPlane.provisioningJobs.recordResourceIds(input.provisioningJobId, {
      app_secret_arn: result.appSecretArn,
    });

    logger.info('tenant database provisioned', {
      schema_version: result.schemaVersion,
      applied_migrations: result.appliedMigrations.length,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('tenant database provisioning failed', { error });
    // Best-effort — never let a bookkeeping failure mask the original error.
    await controlPlane.provisioningJobs
      .recordFailure(input.provisioningJobId, message)
      .catch(() => undefined);
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error('provisioning task failed', error);
  process.exit(1);
});
