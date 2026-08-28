/**
 * A real PostgreSQL database per test file — the same approach `@bmscore/records`
 * takes, and for the same reason.
 *
 * The tool registry's job is to enforce grants and then delegate to RecordEngine. A
 * fake pool could prove the first half and would tell you nothing about the second:
 * whether the query the tool built is one PostgreSQL accepts, and whether a refusal
 * happens *before* any row is touched. Those are the parts worth testing.
 */
import { boundQueryable } from '@bmscore/records';
import { resolveSystemScope, type WorkspaceScope } from '@bmscore/workspaces';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { createLogger } from '@bmscore/shared';
import {
  SecretsManagerCredentialsProvider,
  TenantConnectionManager,
  runTenantMigrations,
} from '@bmscore/tenant-db';
import { makeTestRuntime, type TenantRuntime } from '@bmscore/tenant-runtime';

const HOST = process.env.TEST_PG_HOST ?? 'localhost';
const PORT = Number(process.env.TEST_PG_PORT ?? '5432');
const USER = process.env.TEST_PG_USER ?? 'bmscore';
const PASSWORD = process.env.TEST_PG_PASSWORD ?? 'bmscore_local';
const MAINTENANCE_DB = process.env.TEST_PG_DATABASE ?? 'bmscore_dev';

const UNREACHABLE =
  `Cannot reach PostgreSQL at ${HOST}:${String(PORT)}.\n` +
  `The @bmscore/agents tool suite exercises real queries and needs it. Start it with:\n\n` +
  `    pnpm dev:up\n`;

export interface TestTenant {
  runtime: TenantRuntime;
  /** The tenant's default workspace, resolved from the real database. */
  scope: WorkspaceScope;
  connections: TenantConnectionManager;
  client: pg.Client;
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

export async function createTestTenant(label: string): Promise<TestTenant> {
  const suffix = randomBytes(6).toString('hex');
  const databaseName = `agt_${label}_${suffix}`.toLowerCase().slice(0, 60);

  const admin = await maintenanceClient();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.end();
  }

  await runTenantMigrations({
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
    schemaVersion: 4,
  });

  const scope = await resolveSystemScope(boundQueryable(connections, runtime), runtime);

  return {
    runtime,
    scope,
    connections,
    client,
    async teardown() {
      await connections.drain();
      await client.end();

      const cleanup = await maintenanceClient();
      try {
        await cleanup.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [databaseName],
        );
        await cleanup.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await cleanup.end();
      }
    },
  };
}
