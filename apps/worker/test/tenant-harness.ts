/**
 * A real tenant database for the worker's handler suite.
 *
 * Same helper the domain packages use, for the same reason (see
 * `packages/records/test/test-db.ts`). What the handlers do is almost entirely SQL —
 * matching triggers, claiming an idempotency key, parking and resuming runs — so the only
 * useful test is one against a database that enforces the constraints those guarantees
 * rest on.
 */
import { boundQueryable } from '@bmscore/records';
import { resolveSystemScope, type WorkspaceScope } from '@bmscore/workspaces';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { createLogger } from '@bmscore/shared';
import {
  runTenantMigrations,
  setupLangGraphPersistence,
  SecretsManagerCredentialsProvider,
  TenantConnectionManager,
} from '@bmscore/tenant-db';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { ControlPlane, TenantRegistryEntry } from '@bmscore/control-plane';

const HOST = process.env.TEST_PG_HOST ?? 'localhost';
const PORT = Number(process.env.TEST_PG_PORT ?? '5432');
const USER = process.env.TEST_PG_USER ?? 'bmscore';
const PASSWORD = process.env.TEST_PG_PASSWORD ?? 'bmscore_local';
const MAINTENANCE_DB = process.env.TEST_PG_DATABASE ?? 'bmscore_dev';

const UNREACHABLE =
  `Cannot reach PostgreSQL at ${HOST}:${String(PORT)}.\n` +
  `The @bmscore/worker handler suite exercises real SQL and needs it. Start it with:\n\n` +
  `    pnpm dev:up\n`;

export interface TestTenant {
  runtime: TenantRuntime;
  /** The tenant's default workspace, resolved from the real database. */
  scope: WorkspaceScope;
  connections: TenantConnectionManager;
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

export async function createTestTenant(label: string): Promise<TestTenant> {
  const suffix = randomBytes(6).toString('hex');
  const databaseName = `wkr_${label}_${suffix}`.toLowerCase().slice(0, 60);

  const admin = await maintenanceClient();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.end();
  }

  const connection = {
    host: HOST,
    port: PORT,
    user: USER,
    password: PASSWORD,
    database: databaseName,
  };
  const quiet = createLogger({}, 'error', () => undefined);

  await runTenantMigrations({ connection, logger: quiet });
  // The checkpoint tables are created by provisioning in production; this is the same
  // call `apps/provisioning-task` and `dev:seed-tenant` make.
  await setupLangGraphPersistence({ connection, logger: quiet });

  const client = new pg.Client(connection);
  await client.connect();

  const connections = new TenantConnectionManager({
    credentialsProvider: new SecretsManagerCredentialsProvider(),
    maxConnectionsPerPool: 4,
  });

  const runtime: TenantRuntime = {
    tenantId: `tnt_${suffix}`,
    organisationId: `org${suffix.padEnd(23, '0').slice(0, 23)}`,
    clusterIdentifier: `cluster-${suffix}`,
    writerEndpoint: `${HOST}:${String(PORT)}`,
    databaseName,
    secretArn: `local://${USER}:${PASSWORD}`,
    bucketName: `bucket-${suffix}`,
    schemaVersion: 3,
    capacityPolicy: 'standard',
    awsRegion: 'af-south-1',
    status: 'active',
  };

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

/**
 * A control plane that knows exactly this tenant.
 *
 * `tenantRegistry.get` is the only method the handlers reach — it is how a message's
 * organisation id becomes a database — so it is the only one worth standing up.
 */
export function fakeControlPlane(
  tenant: TestTenant,
  status: TenantRegistryEntry['status'] = 'active',
): ControlPlane {
  const entry: TenantRegistryEntry = {
    tenant_id: tenant.runtime.tenantId,
    organisation_id: tenant.runtime.organisationId,
    aws_region: tenant.runtime.awsRegion,
    cluster_identifier: tenant.runtime.clusterIdentifier,
    cluster_arn: `arn:aws:rds:::cluster/${tenant.runtime.clusterIdentifier}`,
    writer_endpoint: tenant.runtime.writerEndpoint,
    database_name: tenant.runtime.databaseName,
    runtime_secret_arn: tenant.runtime.secretArn,
    s3_bucket: tenant.runtime.bucketName,
    engine_version: '18.4',
    capacity_policy: 'standard',
    infra_mode: 'dedicated',
    plan_key: 'pro',
    plan_status: 'active',
    schema_version: tenant.runtime.schemaVersion,
    status,
    cell_id: 'default',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  return {
    tenantRegistry: {
      get: (organisationId: string) =>
        Promise.resolve(organisationId === entry.organisation_id ? entry : undefined),
    },
  } as unknown as ControlPlane;
}
