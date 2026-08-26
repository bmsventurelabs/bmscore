/**
 * Shared shapes for workspace resolution.
 *
 * `Queryable` is declared structurally here rather than imported from
 * `@bmscore/records`, because `records` depends on *this* package and not the other way
 * round. That direction is deliberate: authorisation is upstream of data access, so a
 * record operation cannot be constructed without the object that authorises it. The two
 * declarations are structurally identical, so a `pg.Pool`, a `PoolClient` or a
 * `TenantConnectionManager` satisfies both.
 */
import type { QueryResult, QueryResultRow } from 'pg';

/** Anything that can run a parameterised query. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

/** One row of `core.workspaces`, as callers see it. */
export interface WorkspaceSummary {
  id: number;
  key: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  createdAt: string;
}

/** Who the caller is, for the rows a workspace mutation writes. */
export interface WorkspaceMutationContext {
  actorId: string;
  requestId?: string;
}

/**
 * Postgres returns `int8` as a string to avoid silent precision loss. A workspace id
 * ends up in comparisons that decide access, so it must be a real safe integer before
 * anything is decided with it.
 */
export function toWorkspaceId(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Unexpected workspace identifier from the tenant database: ${String(value)}`);
  }
  return parsed;
}
