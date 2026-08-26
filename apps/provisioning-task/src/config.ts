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
  /**
   * Database the master user connects to in order to create the tenant's role and, on a
   * shared cluster, the tenant's database itself. `CREATE DATABASE` cannot be issued
   * from inside the database being created, and on a shared cluster there is nothing
   * else to connect to yet.
   */
  adminDatabase: z.string().min(1).default('postgres'),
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
  /**
   * The workspace to install into.
   *
   * Required, not defaulted. A default here would mean a payload that forgot the
   * workspace quietly installed a whole template — six collections, an agent and a
   * workflow — into `general` instead of wherever the operator meant.
   */
  workspaceKey: z.string().min(1),
  stage: z.string().min(1),
  writerEndpoint: z.string().min(1),
  databaseName: z.string().min(1),
  /** The tenant's application credentials, written by `provision-database.ts`. */
  appSecretArn: z.string().min(1),
  awsRegion: z.string().min(1),
});

export type TemplateTaskInput = z.infer<typeof TemplateTaskInputSchema>;

/**
 * Input for the shared→dedicated migration entrypoint (`migrate-tenant.ts`).
 *
 * Carries two clusters' worth of connection details because that is what moving a
 * tenant is: read everything out of one, write it into the other. The `source*` fields
 * describe the shared cluster the tenant is leaving; the unprefixed ones describe the
 * dedicated cluster the upgrade state machine just built, and match the names the
 * provisioning task already uses for "the tenant's cluster".
 */
export const MigrateTaskInputSchema = z.object({
  organisationId: z.string().regex(/^[0-9a-z]{26}$/),
  stage: z.string().min(1),
  databaseName: z.string().min(1),
  awsRegion: z.string().min(1),

  planKey: z.string().min(1),
  capacityPolicy: z.string().min(1),
  sharedClusterId: z.string().min(1),

  /** Shared cluster: host only, plus the credentials to read from and then clean up with. */
  sourceWriterEndpoint: z.string().min(1),
  sourcePort: z.coerce.number().int().positive().default(5432),
  /** The tenant's own application credentials — enough to dump everything it owns. */
  sourceSecretArn: z.string().min(1),
  /** The shared cluster's master credentials — needed to DROP the database afterwards. */
  sourceMasterSecretArn: z.string().min(1),

  /** New dedicated cluster. */
  writerEndpoint: z.string().min(1),
  port: z.coerce.number().int().positive().default(5432),
  masterSecretArn: z.string().min(1),
  /**
   * Applies to **both** clusters — the admin database to connect to when creating the
   * target's role and when dropping the source's database. One field rather than two
   * because `postgres` exists on every Aurora PostgreSQL cluster, so the two are only
   * ever different if someone deliberately made them so, which nothing does.
   */
  adminDatabase: z.string().min(1).default('postgres'),
  clusterIdentifier: z.string().min(1),
  clusterArn: z.string().min(1),
  engineVersion: z.string().min(1),
});

export type MigrateTaskInput = z.infer<typeof MigrateTaskInputSchema>;

export function readMigrateTaskInput(env: NodeJS.ProcessEnv = process.env): MigrateTaskInput {
  return MigrateTaskInputSchema.parse({
    organisationId: env.ORGANISATION_ID,
    stage: env.BMSCORE_STAGE,
    databaseName: env.TENANT_DATABASE_NAME,
    awsRegion: env.AWS_REGION,
    planKey: env.PLAN_KEY,
    capacityPolicy: env.CAPACITY_POLICY,
    sharedClusterId: env.SHARED_CLUSTER_ID,
    sourceWriterEndpoint: env.SOURCE_WRITER_ENDPOINT,
    sourcePort: env.SOURCE_DB_PORT ?? 5432,
    sourceSecretArn: env.SOURCE_SECRET_ARN,
    sourceMasterSecretArn: env.SOURCE_MASTER_SECRET_ARN,
    writerEndpoint: env.TENANT_WRITER_ENDPOINT,
    port: env.TENANT_DB_PORT ?? 5432,
    masterSecretArn: env.TENANT_MASTER_SECRET_ARN,
    adminDatabase: env.TENANT_ADMIN_DATABASE ?? 'postgres',
    clusterIdentifier: env.TENANT_CLUSTER_IDENTIFIER,
    clusterArn: env.TENANT_CLUSTER_ARN,
    engineVersion: env.TENANT_ENGINE_VERSION,
  });
}

export function readTemplateTaskInput(env: NodeJS.ProcessEnv = process.env): TemplateTaskInput {
  return TemplateTaskInputSchema.parse({
    organisationId: env.ORGANISATION_ID,
    templateKey: env.TEMPLATE_KEY,
    workspaceKey: env.WORKSPACE_KEY,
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
    adminDatabase: env.TENANT_ADMIN_DATABASE ?? 'postgres',
  });
}
