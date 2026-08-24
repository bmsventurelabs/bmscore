/**
 * LangGraph checkpoint persistence for a tenant database (plan.md §34, lines 1413-1429).
 *
 * This lives beside `runTenantMigrations` rather than in `@bmscore/agents` because it
 * answers the same question that file does — what does a fully provisioned tenant
 * database contain? — and because both callers that create a tenant database
 * (`apps/provisioning-task` and `scripts/dev-seed-tenant.ts`) already depend on this
 * package and neither should have to pull in an agent runtime to finish a schema.
 *
 * plan.md line 588 and line 1429 both forbid hand-writing LangGraph's internal tables.
 * Nothing here does: `PostgresSaver.setup()` creates and migrates its own schema, and
 * this module only decides *where* (the tenant's `langgraph` schema, which
 * `0001_core_schema.sql` created as an empty namespace for exactly this).
 */
import pg from 'pg';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import type { Logger } from '@bmscore/shared';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { TenantConnectionManager } from './tenant-connection-manager.js';

/** The schema `0001_core_schema.sql` reserves for LangGraph's own tables. */
export const LANGGRAPH_SCHEMA = 'langgraph';

export interface SetupLangGraphOptions {
  connection: pg.PoolConfig;
  logger?: Logger;
}

/**
 * Creates LangGraph's checkpoint tables in the tenant's `langgraph` schema.
 *
 * Idempotent — `setup()` creates only what is missing and runs its own internal
 * migrations — which matters because provisioning must be safely replayable
 * (plan.md line 410) and because the local seeder re-runs against existing databases.
 *
 * Opens and closes its own pool: this runs during provisioning, before any long-lived
 * `TenantConnectionManager` exists. At request time the checkpointer is constructed
 * against the tenant's already-pooled connection instead — see `AgentFactory`.
 */
export async function setupLangGraphPersistence(options: SetupLangGraphOptions): Promise<void> {
  const pool = new pg.Pool({ ...options.connection, max: 1 });

  try {
    // `setup()` issues unqualified DDL, so the schema has to exist first. 0001 creates
    // it, but the local seeder can run against a database built before that migration.
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${LANGGRAPH_SCHEMA}`);

    const saver = new PostgresSaver(pool, undefined, { schema: LANGGRAPH_SCHEMA });
    await saver.setup();

    options.logger?.info('langgraph checkpoint tables ready', { schema: LANGGRAPH_SCHEMA });
  } finally {
    await pool.end();
  }
}

/**
 * A checkpointer on the tenant's existing pooled connection.
 *
 * `PostgresSaver` also offers `fromConnString`, which every tutorial reaches for. Taking
 * it would open a second, unmanaged pool per tenant — invisible to
 * `TenantConnectionManager` and therefore outside every limit plan.md §11 (lines
 * 499-529) establishes: bounded size, LRU eviction, idle timeout, graceful drain. The
 * `constructor(pool, serde, options)` overload borrows the pool we already own, so
 * checkpoint traffic obeys the same limits as everything else.
 *
 * Both the agent runtime and the workflow engine checkpoint into the same tenant schema,
 * so this exists once here rather than twice in the packages above it.
 */
export async function createLangGraphCheckpointer(
  connections: TenantConnectionManager,
  runtime: TenantRuntime,
): Promise<PostgresSaver> {
  const pool = await connections.getPool(runtime);
  return new PostgresSaver(pool, undefined, { schema: LANGGRAPH_SCHEMA });
}
