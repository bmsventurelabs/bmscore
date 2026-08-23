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
import { TENANT_APP_ROLE, tenantSecretName, type Logger } from '@bmscore/shared';
import { runTenantMigrations, schemaVersionFrom } from '@bmscore/tenant-db';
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
    username: TENANT_APP_ROLE,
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
 * Creates the login role and hands it ownership of the tenant database.
 *
 * Postgres has no `CREATE ROLE IF NOT EXISTS`, hence the DO block. On a retry the
 * role already exists and we reset its password to the stored one, which keeps the
 * secret and the database in agreement.
 */
async function ensureAppRole(
  master: pg.Client,
  credentials: StoredCredentials,
  databaseName: string,
  logger: Logger,
): Promise<void> {
  await master.query(
    `DO $$
     BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) THEN
         EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', $1, $2);
       ELSE
         EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', $1, $2);
       END IF;
     END
     $$;`,
    [credentials.username, credentials.password],
  );

  // The application owns its own database: Phase 2 creates business tables at
  // runtime, so the role needs CREATE, not just data privileges.
  await master.query(
    `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${quoteIdent(databaseName)} TO ${quoteIdent(credentials.username)}`,
  );

  // Nothing else should be able to create objects in this database.
  await master.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
  await master.query(`REVOKE ALL ON DATABASE ${quoteIdent(databaseName)} FROM PUBLIC`);

  logger.info('tenant application role ensured', { role: credentials.username });
}

/** Postgres identifier quoting — doubles embedded quotes. */
function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

export async function provisionTenantDatabase(
  input: TaskInput,
  deps: ProvisionDatabaseDeps,
): Promise<ProvisionDatabaseResult> {
  const { arn: appSecretArn, credentials } = await ensureAppSecret(input, deps);

  const masterCredentials = await readMasterCredentials(input, deps);
  const master = new Client({
    host: input.writerEndpoint,
    port: input.port,
    database: input.databaseName,
    user: masterCredentials.username,
    password: masterCredentials.password,
    ssl: { rejectUnauthorized: true },
  });

  await master.connect();
  try {
    await ensureAppRole(master, credentials, input.databaseName, deps.logger);
  } finally {
    await master.end();
  }

  // Migrations run *as the application role* so every schema and table it creates is
  // owned by the identity the API will later connect as.
  const applied = await runTenantMigrations({
    connection: {
      host: input.writerEndpoint,
      port: input.port,
      database: input.databaseName,
      user: credentials.username,
      password: credentials.password,
      ssl: { rejectUnauthorized: true },
    },
    logger: deps.logger,
  });

  return {
    appSecretArn,
    schemaVersion: schemaVersionFrom(applied),
    appliedMigrations: applied.map((migration) => migration.name),
  };
}
