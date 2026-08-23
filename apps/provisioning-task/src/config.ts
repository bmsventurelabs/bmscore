/**
 * Input contract for the one-shot provisioning task.
 *
 * Step Functions passes these as container environment overrides. Validating them up
 * front means a malformed execution fails immediately with a readable message rather
 * than partway through schema creation.
 */
import { z } from 'zod';

export const TaskInputSchema = z.object({
  organisationId: z.string().regex(/^[0-9a-z]{26}$/),
  provisioningJobId: z.string().regex(/^[0-9a-z]{26}$/),
  stage: z.string().min(1),
  /** Aurora writer endpoint, host only — the task appends the port. */
  writerEndpoint: z.string().min(1),
  databaseName: z.string().min(1),
  /** RDS-managed master user secret, created with the cluster. */
  masterSecretArn: z.string().min(1),
  awsRegion: z.string().min(1),
  port: z.coerce.number().int().positive().default(5432),
});

export type TaskInput = z.infer<typeof TaskInputSchema>;

export function readTaskInput(env: NodeJS.ProcessEnv = process.env): TaskInput {
  return TaskInputSchema.parse({
    organisationId: env.ORGANISATION_ID,
    provisioningJobId: env.PROVISIONING_JOB_ID,
    stage: env.BMSCORE_STAGE,
    writerEndpoint: env.TENANT_WRITER_ENDPOINT,
    databaseName: env.TENANT_DATABASE_NAME,
    masterSecretArn: env.TENANT_MASTER_SECRET_ARN,
    awsRegion: env.AWS_REGION,
    port: env.TENANT_DB_PORT ?? 5432,
  });
}
