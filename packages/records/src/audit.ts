/**
 * Audit trail (plan.md §48, lines 1848-1883).
 *
 * Audit rows are written on the same connection as the change they describe, inside
 * the same transaction. That is the point: a committed schema or record change always
 * has its audit row, and a rolled-back one leaves none. Logging after the fact would
 * lose exactly the events most worth having.
 */
import type { Queryable } from './metadata.js';
import type { Actor } from './types.js';

/** Actions this package records. Kept as a union so typos fail the build. */
export type AuditAction =
  | 'collection.created'
  | 'collection.renamed'
  | 'collection.deleted'
  | 'collection.restored'
  | 'collection.purged'
  | 'field.created'
  | 'field.renamed'
  | 'field.deleted'
  | 'field.restored'
  | 'field.purged'
  | 'view.created'
  | 'index.created'
  | 'index.dropped'
  | 'record.created'
  | 'record.updated'
  | 'record.deleted'
  | 'record.restored'
  | 'record.purged';

export interface AuditEvent {
  /**
   * The workspace the action happened in.
   *
   * Required, not optional. Audit is the compliance surface, and the question workspaces
   * create is "what happened in Sales?" — a column that callers may forget answers it
   * for some rows and not others, which is worse than not having it, because the gaps
   * are invisible. Every caller has a scope in hand; this makes them use it.
   */
  workspaceId: number;
  actor: Actor;
  action: AuditAction;
  resourceType: 'collection' | 'field' | 'record' | 'index' | 'view';
  resourceId: string;
  metadata?: Record<string, unknown>;
  requestId?: string;
}

const INSERT_SQL = `
  INSERT INTO core.audit_events
    (actor_type, actor_id, action, resource_type, resource_id, metadata, request_id,
     workspace_id)
  VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
`;

export async function writeAuditEvent(db: Queryable, event: AuditEvent): Promise<void> {
  await db.query(INSERT_SQL, [
    event.actor.type,
    event.actor.id,
    event.action,
    event.resourceType,
    event.resourceId,
    JSON.stringify(event.metadata ?? {}),
    event.requestId ?? null,
    event.workspaceId,
  ]);
}

/** Everything a mutation needs to know about who asked for it. */
export interface MutationContext {
  actor: Actor;
  requestId?: string;
}
