/**
 * Database-side tenant provisioning: application role, privileges, base migrations.
 *
 * Every step is written to be safely replayable, because Step Functions may retry
 * this task after a partial failure (plan.md line 410). The password is minted once
 * and stored in Secrets Manager *before* the role is created, so a retry recovers
 * the same password rather than locking itself out of an already-created role.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import {
  CreateSecretCommand,
  GetSecretValueCommand,
  ResourceExistsException,
  ResourceNotFoundException,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { tenantAppRole, tenantSecretName, type Logger } from '@bmscore/shared';
import {
  auroraTlsOptions,
  ensureDatabase,
  ensureLoginRole,
  executeFormatted,
  runTenantMigrations,
  schemaVersionFrom,
  setupLangGraphPersistence,
} from '@bmscore/tenant-db';
import type { TaskInput } from './config.js';

const { Client } = pg;

export interface ProvisionDatabaseResult {
  appSecretArn: string;
  schemaVersion: number;
  appliedMigrations: string[];
}

export interface ProvisionDatabaseDeps {
  secrets: SecretsManagerClient;
  logger: Logger;
}

/** Generated, never derived — a tenant password must not be reconstructible from ids. */
function generatePassword(): string {
  // Base64url avoids characters that need escaping in connection strings or SQL.
  return randomBytes(36).toString('base64url');
}

interface StoredCredentials {
  username: string;
  password: string;
}

/**
 * Returns the existing secret if a previous attempt already created it, so the whole
 * function is idempotent.
 */
async function ensureAppSecret(
  input: TaskInput,
  deps: ProvisionDatabaseDeps,
): Promise<{ arn: string; credentials: StoredCredentials }> {
  const secretName = tenantSecretName(input.stage, input.organisationId);

  try {
    const existing = await deps.secrets.send(new GetSecretValueCommand({ SecretId: secretName }));
    if (existing.SecretString && existing.ARN) {
      deps.logger.info('reusing existing tenant application secret', { secret_name: secretName });
      return {
        arn: existing.ARN,
        credentials: JSON.parse(existing.SecretString) as StoredCredentials,
      };
    }
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) throw error;
  }

  const credentials: StoredCredentials = {
    username: tenantAppRole(input.organisationId),
    password: generatePassword(),
  };

  try {
    const created = await deps.secrets.send(
      new CreateSecretCommand({
        Name: secretName,
        SecretString: JSON.stringify({
          ...credentials,
          engine: 'postgres',
          host: input.writerEndpoint,
          port: input.port,
          dbname: input.databaseName,
        }),
        Description: `bmscore tenant application credentials for organisation ${input.organisationId}`,
        Tags: [
          { Key: 'bmscore:stage', Value: input.stage },
          { Key: 'bmscore:organisation-id', Value: input.organisationId },
          { Key: 'bmscore:managed-by', Value: 'tenant-provisioning' },
        ],
      }),
    );
    if (!created.ARN) throw new Error('CreateSecret returned no ARN');
    return { arn: created.ARN, credentials };
  } catch (error) {
    // Lost a race with a concurrent attempt — read back what the winner wrote.
    if (error instanceof ResourceExistsException) {
      const existing = await deps.secrets.send(new GetSecretValueCommand({ SecretId: secretName }));
      if (!existing.ARN || !existing.SecretString) throw error;
      return {
        arn: existing.ARN,
        credentials: JSON.parse(existing.SecretString) as StoredCredentials,
      };
    }
    throw error;
  }
}

async function readMasterCredentials(
  input: TaskInput,
  deps: ProvisionDatabaseDeps,
): Promise<StoredCredentials> {
  const result = await deps.secrets.send(
    new GetSecretValueCommand({ SecretId: input.masterSecretArn }),
  );
  if (!result.SecretString) throw new Error('Master secret has no value');
  return JSON.parse(result.SecretString) as StoredCredentials;
}

/**
 * Creates the login role and, on a shared cluster, the tenant's database.
 *
 * Runs against the cluster's **admin** database rather than the tenant's, because on a
 * shared cluster the tenant's database does not exist yet and cannot be connected to.
 * `CREATE DATABASE` also cannot run from inside the database it creates.
 *
 * On a dedicated cluster `ensureDatabase` finds the database RDS already created from
 * `createDBCluster`'s `DatabaseName` and returns false — the dedicated path reaches
 * exactly the same end state it did before shared clusters existed, via one extra
 * no-op check.
 *
 * On a retry the role already exists and `ensureLoginRole` resets its password to the
 * stored one, keeping the secret and the database in agreement. This is *only* safe
 * because the role name is derived per organisation: with a cluster-wide fixed name, a
 * second tenant's provisioning would reset the first tenant's password out from under
 * it. See `tenantAppRole`.
 */
async function ensureRoleAndDatabase(
  admin: pg.Client,
  credentials: StoredCredentials,
  databaseName: string,
  logger: Logger,
): Promise<void> {
  const outcome = await ensureLoginRole(admin, credentials.username, credentials.password);

  if (await ensureDatabase(admin, databaseName, credentials.username)) {
    logger.info('created tenant database on shared cluster', { database_name: databaseName });
  }

  // The application owns its own database: Phase 2 creates business tables at
  // runtime, so the role needs CREATE, not just data privileges.
  await executeFormatted(admin, 'GRANT CONNECT, CREATE, TEMPORARY ON DATABASE %I TO %I', [
    databaseName,
    credentials.username,
  ]);

  // The isolation guarantee on a shared cluster. Postgres grants CONNECT to PUBLIC on a
  // new database by default, so without this revoke *every* tenant role on the cluster
  // could connect to *every* other tenant's database. Harmless when the cluster has one
  // tenant, load-bearing the moment it has two.
  await executeFormatted(admin, 'REVOKE ALL ON DATABASE %I FROM PUBLIC', [databaseName]);

  logger.info('tenant application role ensured', { role: credentials.username, outcome });
}

/** Database-scoped hardening; must run connected to the tenant's own database. */
async function hardenPublicSchema(tenantDb: pg.Client): Promise<void> {
  // Nothing else should be able to create objects in this database.
  await tenantDb.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
}

export async function provisionTenantDatabase(
  input: TaskInput,
  deps: ProvisionDatabaseDeps,
): Promise<ProvisionDatabaseResult> {
  const { arn: appSecretArn, credentials } = await ensureAppSecret(input, deps);

  const masterCredentials = await readMasterCredentials(input, deps);
  const masterConnection = {
    host: input.writerEndpoint,
    port: input.port,
    user: masterCredentials.username,
    password: masterCredentials.password,
    ssl: auroraTlsOptions(),
  };

  // Two master connections rather than one: the first cannot be to the tenant database,
  // because on a shared cluster that database is what it is about to create.
  const admin = new Client({ ...masterConnection, database: input.adminDatabase });
  await admin.connect();
  try {
    await ensureRoleAndDatabase(admin, credentials, input.databaseName, deps.logger);
  } finally {
    await admin.end();
  }

  const tenantDb = new Client({ ...masterConnection, database: input.databaseName });
  await tenantDb.connect();
  try {
    await hardenPublicSchema(tenantDb);
  } finally {
    await tenantDb.end();
  }

  // Migrations run *as the application role* so every schema and table it creates is
  // owned by the identity the API will later connect as.
  const appConnection = {
    host: input.writerEndpoint,
    port: input.port,
    database: input.databaseName,
    user: credentials.username,
    password: credentials.password,
    ssl: auroraTlsOptions(),
  };

  const applied = await runTenantMigrations({
    connection: appConnection,
    logger: deps.logger,
  });

  // plan.md line 1424: initialise the checkpointer during provisioning. It runs as the
  // same role for the same reason the migrations do, and after them because it needs
  // the `langgraph` schema that 0001 creates.
  await setupLangGraphPersistence({ connection: appConnection, logger: deps.logger });

  return {
    appSecretArn,
    schemaVersion: schemaVersionFrom(applied),
    appliedMigrations: applied.map((migration) => migration.name),
  };
}
