/**
 * A migrated tenant database, for the suites in this package.
 *
 * Deliberately much smaller than the `createTestTenant` helpers in `@bmscore/records`
 * and friends: everything here takes a `Queryable`, and a `pg.Client` already satisfies
 * that, so there is no `TenantConnectionManager`, no credentials provider and no pool to
 * drain. The runtime object comes from `makeTestRuntime` rather than being hand-built,
 * which is the drift those six copies each fell into independently.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createLogger } from '@bmscore/shared';
import { makeTestRuntime } from '@bmscore/tenant-runtime';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import { runTenantMigrations } from '@bmscore/tenant-db';

const HOST = process.env.TEST_PG_HOST ?? 'localhost';
const PORT = Number(process.env.TEST_PG_PORT ?? '5432');
const USER = process.env.TEST_PG_USER ?? 'bmscore';
const PASSWORD = process.env.TEST_PG_PASSWORD ?? 'bmscore_local';
const MAINTENANCE_DB = process.env.TEST_PG_DATABASE ?? 'bmscore_dev';

const quiet = createLogger({}, 'error', () => undefined);

export interface TestTenant {
  runtime: TenantRuntime;
  client: pg.Client;
  databaseName: string;
  teardown(): Promise<void>;
}

function connection(database: string): pg.ClientConfig {
  return { host: HOST, port: PORT, user: USER, password: PASSWORD, database };
}

async function admin(): Promise<pg.Client> {
  const client = new pg.Client(connection(MAINTENANCE_DB));
  try {
    await client.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach PostgreSQL at ${HOST}:${String(PORT)}. Start it with: pnpm dev:up`,
      { cause: error },
    );
  }
  return client;
}

export async function createTestTenant(label: string): Promise<TestTenant> {
  const suffix = randomBytes(6).toString('hex');
  const databaseName = `wsp_${label}_${suffix}`.toLowerCase().slice(0, 60);

  const maintenance = await admin();
  try {
    await maintenance.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await maintenance.end();
  }

  await runTenantMigrations({ connection: connection(databaseName), logger: quiet });

  const client = new pg.Client(connection(databaseName));
  await client.connect();

  const runtime = makeTestRuntime({
    tenantId: `tnt_${suffix}`,
    databaseName,
    writerEndpoint: `${HOST}:${String(PORT)}`,
  });

  return {
    runtime,
    client,
    databaseName,
    async teardown() {
      await client.end();
      const cleanup = await admin();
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

/** Runs `fn` inside a transaction, as the API layer's `withTransaction` does. */
export async function inTransaction<T>(client: pg.Client, fn: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await fn();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
