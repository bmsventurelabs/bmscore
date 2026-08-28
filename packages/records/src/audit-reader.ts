/**
 * The read side of `core.audit_events`.
 *
 * That table has existed since migration `0001` and was workspace-scoped by `0006`. Every
 * schema change and every record mutation has been writing to it, transactionally, for
 * the whole life of the product — and nothing has ever read it. "The audit trail is
 * write-only" was on the roadmap's evidence table for exactly that reason.
 *
 * This is purely additive: no writer changes, no migration, no new column. The work is
 * entirely in asking the right questions of rows that were already there.
 *
 * ## Two things the query has to get right
 *
 * **Scope by workspace, always.** `0006` added `workspace_id` because the question
 * workspaces create is "what happened in Sales?". A reader that ignored it would let a
 * member of one department read the other's history — §1.11 puts that predicate in
 * application code, and this is one of the places that carries it.
 *
 * **Keyset pagination, not OFFSET.** An audit log is append-only and read newest-first,
 * which is the exact shape where `OFFSET` degrades: page 50 makes PostgreSQL walk 5,000
 * rows to discard them. `(created_at, id)` is unique and monotonic, so a keyset is both
 * cheaper and stable while new rows arrive underneath the reader — which they will,
 * because reading the log is itself something people do while the system is being used.
 */
import type { Queryable } from './metadata.js';

export interface AuditEventView {
  id: string;
  workspaceId: number | null;
  actorType: string;
  actorId: string | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  metadata: Record<string, unknown>;
  requestId: string | null;
  createdAt: Date;
}

interface AuditRow {
  id: string;
  workspace_id: string | null;
  actor_type: string;
  actor_id: string | null;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  metadata: unknown;
  request_id: string | null;
  created_at: Date;
}

export interface AuditQuery {
  /**
   * Which workspaces the reader may see. **Required, and an empty list returns nothing.**
   *
   * Not optional with a "no filter" meaning: an audit reader that defaults to unfiltered
   * is one refactor away from showing every department's history to anybody, and the
   * failure would be silent because the rows look plausible.
   */
  workspaceIds: readonly number[];
  /** Narrow to one action (`record.deleted`) or a prefix (`collection.`). */
  action?: string;
  actorId?: string;
  resourceType?: string;
  resourceId?: string;
  /** `{ createdAt, id }` of the last row of the previous page. */
  cursor?: { createdAt: string; id: string };
  limit?: number;
}

export interface AuditPage {
  events: AuditEventView[];
  nextCursor: { createdAt: string; id: string } | null;
}

const SELECT_LIST = `
  SELECT a.id::text           AS id,
         a.workspace_id::text AS workspace_id,
         a.actor_type,
         a.actor_id,
         a.action,
         a.resource_type,
         a.resource_id,
         a.metadata,
         a.request_id,
         a.created_at
    FROM core.audit_events a`;

export async function readAuditEvents(db: Queryable, query: AuditQuery): Promise<AuditPage> {
  if (query.workspaceIds.length === 0) return { events: [], nextCursor: null };

  const limit = Math.min(query.limit ?? 50, 200);
  const values: unknown[] = [[...query.workspaceIds]];
  const conditions = ['a.workspace_id = ANY($1)'];

  if (query.action !== undefined && query.action.length > 0) {
    // A trailing dot means "this family": `collection.` matches created, renamed,
    // deleted, restored and purged without the caller listing them.
    if (query.action.endsWith('.')) {
      values.push(`${query.action}%`);
      conditions.push(`a.action LIKE $${String(values.length)}`);
    } else {
      values.push(query.action);
      conditions.push(`a.action = $${String(values.length)}`);
    }
  }

  if (query.actorId !== undefined && query.actorId.length > 0) {
    values.push(query.actorId);
    conditions.push(`a.actor_id = $${String(values.length)}`);
  }

  if (query.resourceType !== undefined && query.resourceType.length > 0) {
    values.push(query.resourceType);
    conditions.push(`a.resource_type = $${String(values.length)}`);
  }

  if (query.resourceId !== undefined && query.resourceId.length > 0) {
    values.push(query.resourceId);
    conditions.push(`a.resource_id = $${String(values.length)}`);
  }

  if (query.cursor) {
    // Row-value comparison rather than `created_at < $n OR (created_at = $n AND id < $m)`.
    // Both are correct; this one is a single expression PostgreSQL can match against the
    // `(created_at DESC)` index without the planner having to prove the OR equivalent.
    values.push(query.cursor.createdAt, query.cursor.id);
    conditions.push(
      `(a.created_at, a.id) < ($${String(values.length - 1)}::timestamptz, $${String(values.length)}::bigint)`,
    );
  }

  // One extra row to answer "is there another page" without a second COUNT over a table
  // that only grows.
  values.push(limit + 1);

  const result = await db.query<AuditRow>(
    `${SELECT_LIST}
      WHERE ${conditions.join(' AND ')}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT $${String(values.length)}`,
    values,
  );

  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
  const events = rows.map(toView);
  const last = events[events.length - 1];

  return {
    events,
    nextCursor:
      hasMore && last ? { createdAt: last.createdAt.toISOString(), id: last.id } : null,
  };
}

/** The distinct actions present, so a filter offers what actually happened. */
export async function auditActions(
  db: Queryable,
  workspaceIds: readonly number[],
): Promise<string[]> {
  if (workspaceIds.length === 0) return [];

  const result = await db.query<{ action: string }>(
    `SELECT DISTINCT action FROM core.audit_events WHERE workspace_id = ANY($1) ORDER BY action`,
    [[...workspaceIds]],
  );
  return result.rows.map((row) => row.action);
}

function toView(row: AuditRow): AuditEventView {
  return {
    id: row.id,
    workspaceId: row.workspace_id === null ? null : Number(row.workspace_id),
    actorType: row.actor_type,
    actorId: row.actor_id,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    requestId: row.request_id,
    createdAt: row.created_at,
  };
}
