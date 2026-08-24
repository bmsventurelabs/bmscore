/**
 * Transaction and connection helpers over TenantConnectionManager.
 *
 * Every schema change in this package pairs DDL on the `data` schema with metadata
 * rows in `core`. plan.md line 713 requires those to be consistent, and PostgreSQL's
 * transactional DDL is what makes it achievable: a failed `ALTER TABLE` rolls the
 * `core.fields` insert back with it, so the catalogue can never describe a column that
 * does not exist.
 */
import type { PoolClient } from 'pg';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import type { Queryable } from './metadata.js';

/** Adapts the manager's per-runtime API to the plain `Queryable` this package uses. */
export function boundQueryable(
  connections: TenantConnectionManager,
  runtime: TenantRuntime,
): Queryable {
  return {
    query: (text, values) => connections.query(runtime, text, values),
  };
}

/**
 * Runs `fn` inside a transaction on one pooled connection.
 *
 * The client is released in every path. A rollback failure is swallowed deliberately:
 * it means the connection is already broken, and the original error is the one worth
 * propagating.
 */
export async function withTransaction<T>(
  connections: TenantConnectionManager,
  runtime: TenantRuntime,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await connections.connect(runtime);
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Connection is unusable; the original error is more informative.
    }
    throw error;
  } finally {
    client.release();
  }
}
