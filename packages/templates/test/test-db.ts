/**
 * A real PostgreSQL database per test file — the same helper `@bmscore/records` and
 * `@bmscore/workflows` use.
 *
 * Template installation is almost entirely DDL: six collections, their typed columns,
 * their relationship junction tables and the indexes those earn. A mocked pool would
 * only prove the generated SQL matched the SQL we expected to generate, which is the
 * one thing never in doubt. What matters is that PostgreSQL accepts it — so these
 * suites run against the Postgres from `docker-compose.yml`, each file in its own
 * throwaway database migrated with the real tenant migrations.
 */
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { createLogger } from '@bmscore/shared';
import { runTenantMigrations, setupLangGraphPersistence } from '@bmscore/tenant-db';
import { boundQueryable } from '@bmscore/records';
import { resolveSystemScope, type WorkspaceScope } from '@bmscore/workspaces';
import { makeTestRuntime, type TenantRuntime } from '@bmscore/tenant-runtime';
import { SecretsManagerCredentialsProvider, TenantConnectionManager } from '@bmscore/tenant-db';

const HOST = process.env.TEST_PG_HOST ?? 'localhost';
const PORT = Number(process.env.TEST_PG_PORT ?? '5432');
const USER = process.env.TEST_PG_USER ?? 'bmscore';
const PASSWORD = process.env.TEST_PG_PASSWORD ?? 'bmscore_local';
const MAINTENANCE_DB = process.env.TEST_PG_DATABASE ?? 'bmscore_dev';

const UNREACHABLE =
  `Cannot reach PostgreSQL at ${HOST}:${String(PORT)}.\n` +
  `The @bmscore/templates suites exercise real DDL and need it. Start it with:\n\n` +
  `    pnpm dev:up\n`;

export interface TestTenant {
  runtime: TenantRuntime;
  /** The tenant's default workspace, resolved from the real database. */
  scope: WorkspaceScope;
  connections: TenantConnectionManager;
  /** Direct client on the tenant database, for assertions about the real catalogue. */
  client: pg.Client;
  databaseName: string;
  teardown(): Promise<void>;
}

async function maintenanceClient(): Promise<pg.Client> {
  const client = new pg.Client({
    host: HOST,
    port: PORT,
    user: USER,
    password: PASSWORD,
    database: MAINTENANCE_DB,
  });

  try {
    await client.connect();
  } catch (error) {
    throw new Error(UNREACHABLE, { cause: error });
  }
  return client;
}

/**
 * Creates a migrated tenant database and everything needed to talk to it the way the
 * application does — through TenantConnectionManager, against a TenantRuntime.
 */
export async function createTestTenant(label: string): Promise<TestTenant> {
  const suffix = randomBytes(6).toString('hex');
  const databaseName = `tpl_${label}_${suffix}`.toLowerCase().slice(0, 60);

  const admin = await maintenanceClient();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.end();
  }

  await runTenantMigrations({
    connection: { host: HOST, port: PORT, user: USER, password: PASSWORD, database: databaseName },
    // Migrations are chatty and there is one run per test file; discard the output.
    logger: createLogger({}, 'error', () => undefined),
  });

  // The checkpoint tables are created by provisioning in production; this is the same
  // call `apps/provisioning-task` and `dev:seed-tenant` make.
  await setupLangGraphPersistence({
    connection: { host: HOST, port: PORT, user: USER, password: PASSWORD, database: databaseName },
    logger: createLogger({}, 'error', () => undefined),
  });

  const client = new pg.Client({
    host: HOST,
    port: PORT,
    user: USER,
    password: PASSWORD,
    database: databaseName,
  });
  await client.connect();

  // `local://` is the credentials scheme the dev path already uses, so the manager is
  // constructed exactly as production does — only the secret reference differs.
  const connections = new TenantConnectionManager({
    credentialsProvider: new SecretsManagerCredentialsProvider(),
    maxConnectionsPerPool: 4,
  });

  // Built through the shared fixture rather than by hand. Five of these harnesses
  // hand-rolled this object and all five were missing `planKey`, `planStatus` and
  // `infraMode` — the exact drift `test-fixtures.ts` was written to stop, and it went
  // unnoticed until `TenantExecutionPolicy` read one of them.
  const runtime: TenantRuntime = makeTestRuntime({
    tenantId: `tnt_${suffix}`,
    organisationId: `org${suffix.padEnd(23, '0').slice(0, 23)}`,
    clusterIdentifier: `cluster-${suffix}`,
    writerEndpoint: `${HOST}:${String(PORT)}`,
    databaseName,
    secretArn: `local://${USER}:${PASSWORD}`,
    bucketName: `bucket-${suffix}`,
    schemaVersion: 3,
  });

  const scope = await resolveSystemScope(boundQueryable(connections, runtime), runtime);

  return {
    runtime,
    scope,
    connections,
    client,
    databaseName,
    async teardown() {
      await connections.drain();
      await client.end();

      const cleanup = await maintenanceClient();
      try {
        // Anything still holding the database open would block the DROP.
        await cleanup.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [databaseName],
        );
        await cleanup.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

/** Reads the real column types PostgreSQL ended up with, for schema assertions. */
export async function describeTable(
  client: pg.Client,
  schema: string,
  table: string,
): Promise<Record<string, string>> {
  const result = await client.query<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position`,
    [schema, table],
  );

  return Object.fromEntries(result.rows.map((row) => [row.column_name, row.data_type]));
}

export async function tableExists(
  client: pg.Client,
  schema: string,
  table: string,
): Promise<boolean> {
  const result = await client.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2
     ) AS present`,
    [schema, table],
  );
  return result.rows[0]?.present ?? false;
}
