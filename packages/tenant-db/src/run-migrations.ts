/**
 * Runs the tenant base migrations against one tenant database.
 *
 * Invoked from two places: the one-shot ECS provisioning task during tenant creation
 * (plan.md §9, line 401) and the local development seeder (plan.md §53). Both drive
 * the same function so a locally seeded tenant has exactly the schema a provisioned
 * one gets.
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runner } from 'node-pg-migrate';
import type { ClientConfig } from 'pg';
import { createLogger, type Logger } from '@bmscore/shared';

/** node-pg-migrate does not re-export this from its bundle, so derive it. */
export type RunMigration = Awaited<ReturnType<typeof runner>>[number];

/**
 * plan.md line 571 lists `schema_migrations` among the tenant's core tables, so the
 * migration tracking table is named to match rather than left at the library default.
 */
export const MIGRATIONS_TABLE = 'schema_migrations';
export const MIGRATIONS_SCHEMA = 'core';

/** Resolves to `packages/tenant-db/migrations`, whether running from src or dist. */
export function migrationsDirectory(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'migrations');
}

export interface RunTenantMigrationsOptions {
  connection: ClientConfig;
  direction?: 'up' | 'down';
  dryRun?: boolean;
  logger?: Logger;
  migrationsDir?: string;
}

export async function runTenantMigrations(
  options: RunTenantMigrationsOptions,
): Promise<RunMigration[]> {
  const log = options.logger ?? createLogger({ component: 'tenant-migrations' });
  const dir = options.migrationsDir ?? migrationsDirectory();

  const applied = await runner({
    databaseUrl: options.connection,
    dir,
    direction: options.direction ?? 'up',
    migrationsTable: MIGRATIONS_TABLE,
    migrationsSchema: MIGRATIONS_SCHEMA,
    // The first migration creates `core`, but the tracking table lives there too —
    // so the schema must exist before the runner writes its first row.
    createMigrationsSchema: true,
    dryRun: options.dryRun ?? false,
    // Migrations advisory-lock by default; keep it, since a Step Functions retry can
    // overlap with the attempt it is replacing.
    noLock: false,
    // ...and *wait* for that attempt rather than the library default of `fail`.
    //
    // Both modes are safe — neither applies a migration twice. The difference is what an
    // overlap costs. Under `fail` the retry throws "Another migration is already
    // running", Step Functions records a failed attempt, and a tenant whose first
    // attempt was seconds from succeeding can still land in `failed`. Under `wait` the
    // retry blocks until the holder finishes, finds nothing left to apply, and exits
    // clean — which is the outcome the retry existed to produce.
    //
    // Waiting cannot hang indefinitely: `pg_advisory_lock` is session-scoped, so a
    // provisioning task that dies releases the lock when its connection closes.
    advisoryLockMode: 'wait',
    singleTransaction: true,
    logger: {
      info: (message: string) => log.info(message),
      warn: (message: string) => log.warn(message),
      error: (message: string) => log.error(message),
      debug: (message: string) => log.debug(message),
    },
  });

  log.info('tenant migrations complete', {
    applied: applied.length,
    migrations: applied.map((m) => m.name),
  });
  return applied;
}

/** Highest applied migration number, stored on the Tenant Registry as `schema_version`. */
export function schemaVersionFrom(applied: readonly RunMigration[], previous = 0): number {
  const numbers = applied
    .map((migration) => Number.parseInt(migration.name.split('_')[0] ?? '', 10))
    .filter((value) => Number.isInteger(value));
  return numbers.length > 0 ? Math.max(previous, ...numbers) : previous;
}
