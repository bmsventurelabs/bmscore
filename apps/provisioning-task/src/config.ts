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

/**
 * Input for the template-install entrypoint (`install-template.ts`).
 *
 * A different shape from `TaskInputSchema`, because it runs at a different time against
 * a different state of the world: the tenant is already `active`, its application role
 * and secret already exist, and there is no provisioning job in flight. It connects as
 * the application user rather than the master user, so it holds no more privilege than
 * the API would.
 */
export const TemplateTaskInputSchema = z.object({
  organisationId: z.string().regex(/^[0-9a-z]{26}$/),
  templateKey: z.string().min(1),
  stage: z.string().min(1),
  writerEndpoint: z.string().min(1),
  databaseName: z.string().min(1),
  /** The tenant's application credentials, written by `provision-database.ts`. */
  appSecretArn: z.string().min(1),
  awsRegion: z.string().min(1),
});

export type TemplateTaskInput = z.infer<typeof TemplateTaskInputSchema>;

export function readTemplateTaskInput(
  env: NodeJS.ProcessEnv = process.env,
): TemplateTaskInput {
  return TemplateTaskInputSchema.parse({
    organisationId: env.ORGANISATION_ID,
    templateKey: env.TEMPLATE_KEY,
    stage: env.BMSCORE_STAGE,
    writerEndpoint: env.TENANT_WRITER_ENDPOINT,
    databaseName: env.TENANT_DATABASE_NAME,
    appSecretArn: env.TENANT_APP_SECRET_ARN,
    awsRegion: env.AWS_REGION,
  });
}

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
