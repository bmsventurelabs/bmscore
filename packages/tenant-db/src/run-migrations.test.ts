/**
 * Tenant schema migration, against a real PostgreSQL database (Phase 6: "schema
 * migration upgrade").
 *
 * Provisioning a *new* tenant is well covered — every suite in the workspace that needs a
 * database gets one that way. What had no test is the case that only arrives once the
 * product is live: **an existing tenant, holding real data, being brought forward when a
 * new migration ships.** Phases 2-5 each amended the schema (`0002`-`0005`), so this has
 * already happened four times; Phase 6 is where it stops being assumed to work.
 *
 * Three properties matter, and all three are properties of PostgreSQL plus
 * `node-pg-migrate` rather than of our code, which is why they are tested against a real
 * database:
 *
 *   - only the *unapplied* migrations run, and re-running applies nothing;
 *   - data written before the upgrade is still there afterwards;
 *   - a migration that fails leaves no trace — neither a tracking row nor half its DDL —
 *     so the retry a Step Functions catch will issue starts from a clean state.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import { createLogger } from '@bmscore/shared';
import { migrationsDirectory, runTenantMigrations, schemaVersionFrom } from './run-migrations.js';

const HOST = process.env.TEST_PG_HOST ?? 'localhost';
const PORT = Number(process.env.TEST_PG_PORT ?? '5432');
const USER = process.env.TEST_PG_USER ?? 'bmscore';
const PASSWORD = process.env.TEST_PG_PASSWORD ?? 'bmscore_local';
const MAINTENANCE_DB = process.env.TEST_PG_DATABASE ?? 'bmscore_dev';

const quiet = createLogger({}, 'error', () => undefined);

const databases: string[] = [];
let temporaryDirs: string[] = [];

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

/** An empty database, as a freshly provisioned tenant has before migrations run. */
async function emptyDatabase(label: string): Promise<string> {
  const name = `mig_${label}_${randomBytes(4).toString('hex')}`.toLowerCase();
  const client = await admin();
  try {
    await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }
  databases.push(name);
  return name;
}

/**
 * Every migration that ships, in the order it applies.
 *
 * Derived rather than written down. These assertions are about *which* migrations run,
 * not about how many exist, and hard-coding the count means every future migration
 * breaks this file for a reason that has nothing to do with what it tests.
 */
async function migrationNames(): Promise<string[]> {
  const source = migrationsDirectory();
  return (await readdir(source)).filter((name) => name.endsWith('.sql')).sort();
}

/** The name as `core.schema_migrations` records it — the filename without `.sql`. */
function appliedName(fileName: string): string {
  return fileName.replace(/\.sql$/, '');
}

/** A migrations directory holding only the first `count` migrations — an older release. */
async function partialMigrations(count: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'bmscore-migrations-'));
  temporaryDirs.push(dir);

  const source = migrationsDirectory();
  const all = await migrationNames();
  for (const name of all.slice(0, count)) {
    await copyFile(path.join(source, name), path.join(dir, name));
  }
  return dir;
}

async function appliedNames(database: string): Promise<string[]> {
  const client = new pg.Client(connection(database));
  await client.connect();
  try {
    const result = await client.query<{ name: string }>(
      `SELECT name FROM core.schema_migrations ORDER BY name`,
    );
    return result.rows.map((row) => row.name);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  // Fail fast and clearly if the local stack is not running.
  await (await admin()).end();
}, 30_000);

afterEach(async () => {
  await Promise.all(temporaryDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  temporaryDirs = [];
});

afterAll(async () => {
  const client = await admin();
  try {
    for (const name of databases) {
      await client.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [name],
      );
      await client.query(`DROP DATABASE IF EXISTS "${name}"`);
    }
  } finally {
    await client.end();
  }
}, 60_000);

describe('runTenantMigrations', () => {
  it('brings an empty database up to the current schema version', async () => {
    const database = await emptyDatabase('fresh');

    const applied = await runTenantMigrations({ connection: connection(database), logger: quiet });

    expect(applied.length).toBeGreaterThan(0);
    // `schema_version` on the Tenant Registry is derived from this, and the registry is
    // what decides whether a tenant needs upgrading at all.
    expect(schemaVersionFrom(applied)).toBe(applied.length);
    expect(await appliedNames(database)).toHaveLength(applied.length);
  }, 60_000);

  it('applies nothing the second time', async () => {
    const database = await emptyDatabase('idempotent');

    const first = await runTenantMigrations({ connection: connection(database), logger: quiet });
    const second = await runTenantMigrations({ connection: connection(database), logger: quiet });

    // Provisioning retries, and the local seeder is run repeatedly by hand. Neither may
    // re-apply a migration that has already run.
    expect(second).toHaveLength(0);
    expect(await appliedNames(database)).toHaveLength(first.length);
  }, 60_000);

  it('applies only the migrations an existing tenant is missing', async () => {
    const database = await emptyDatabase('upgrade');

    // A tenant provisioned two releases ago, whatever "two releases ago" currently means.
    const all = await migrationNames();
    const cut = Math.max(1, all.length - 2);

    const old = await partialMigrations(cut);
    const before = await runTenantMigrations({
      connection: connection(database),
      migrationsDir: old,
      logger: quiet,
    });
    expect(schemaVersionFrom(before)).toBe(cut);

    // The new release ships; this tenant is upgraded in place.
    const upgrade = await runTenantMigrations({ connection: connection(database), logger: quiet });

    // The point of the assertion: exactly the missing ones, in order, and nothing else.
    expect(upgrade.map((migration) => migration.name)).toEqual(all.slice(cut).map(appliedName));
    expect(schemaVersionFrom(upgrade, cut)).toBe(all.length);
    expect(await appliedNames(database)).toHaveLength(all.length);
  }, 90_000);

  it('preserves a tenant’s data across an upgrade', async () => {
    const database = await emptyDatabase('preserve');

    const old = await partialMigrations(3);
    await runTenantMigrations({
      connection: connection(database),
      migrationsDir: old,
      logger: quiet,
    });

    // Something only a live tenant would have: a row written before the upgrade.
    const client = new pg.Client(connection(database));
    await client.connect();
    await client.query(
      `INSERT INTO core.outbox (event_type, payload) VALUES ('record.created', '{"collection":"x"}'::jsonb)`,
    );
    await client.end();

    await runTenantMigrations({ connection: connection(database), logger: quiet });

    const after = new pg.Client(connection(database));
    await after.connect();
    try {
      const rows = await after.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM core.outbox`,
      );
      // An upgrade that dropped and recreated a table would pass every schema assertion
      // and still lose the customer's data.
      expect(rows.rows[0]?.count).toBe('1');
    } finally {
      await after.end();
    }
  }, 90_000);

  it('leaves nothing behind when a migration fails', async () => {
    const database = await emptyDatabase('rollback');
    await runTenantMigrations({ connection: connection(database), logger: quiet });
    const before = await appliedNames(database);

    // A release whose new migration is broken: it creates a table, then fails.
    const broken = await mkdtemp(path.join(tmpdir(), 'bmscore-migrations-'));
    temporaryDirs.push(broken);
    // Numbered far past anything that will ship, so it can never collide with a real
    // migration's name in `core.schema_migrations`.
    await writeFile(
      path.join(broken, '9999_broken.sql'),
      `CREATE TABLE core.half_created (id int);\nSELECT * FROM core.table_that_does_not_exist;\n`,
    );

    await expect(
      runTenantMigrations({
        connection: connection(database),
        migrationsDir: broken,
        logger: quiet,
      }),
    ).rejects.toThrow();

    const client = new pg.Client(connection(database));
    await client.connect();
    try {
      const partial = await client.query<{ present: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'core' AND table_name = 'half_created'
         ) AS present`,
      );
      // `singleTransaction: true` is what makes the Step Functions retry safe: a failed
      // attempt must be indistinguishable from one that never ran.
      expect(partial.rows[0]?.present).toBe(false);
    } finally {
      await client.end();
    }

    expect(await appliedNames(database)).toEqual(before);
  }, 90_000);

  it('serialises two concurrent runs against the same database', async () => {
    const database = await emptyDatabase('concurrent');

    // Step Functions can retry a provisioning step while the attempt it is replacing is
    // still running. The advisory lock stops both from applying the same migration — and
    // `advisoryLockMode: 'wait'` is what makes the loser *wait and then succeed* rather
    // than throw. Under the library's default of `fail` this test fails outright, which
    // is how the setting was found.
    const [a, b] = await Promise.all([
      runTenantMigrations({ connection: connection(database), logger: quiet }),
      runTenantMigrations({ connection: connection(database), logger: quiet }),
    ]);

    const expected = (await migrationNames()).length;
    const total = a.length + b.length;
    expect(total).toBe(expected);
    expect(await appliedNames(database)).toHaveLength(expected);
  }, 90_000);
});
