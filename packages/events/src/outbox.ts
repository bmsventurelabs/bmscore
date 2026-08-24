/**
 * The transactional outbox (plan.md §20 lines 882-908, §22 lines 942-970).
 *
 * `core.outbox` was created by migration 0001; this is the code that finally uses it.
 *
 * The rule the whole design rests on: **the record mutation and the outbox insert commit
 * atomically** (line 898). That is why `insertOutboxEvent` takes a `PoolClient` rather
 * than resolving its own connection — it must run on the caller's open transaction, not
 * beside it. Publishing to SQS then happens *after* commit, and is allowed to fail; a
 * row nobody managed to publish is simply still `pending`, and the reconciler finds it.
 *
 * The inverse — publish first, then commit — is the bug this shape exists to prevent: it
 * can announce a record that never existed.
 */
import type { PoolClient } from 'pg';
import type { OutboxEvent } from './types.js';

export interface OutboxInsert {
  eventType: string;
  payload: unknown;
}

/**
 * Writes one event on the caller's transaction and returns its id.
 *
 * The id matters to the caller: it is the SQS deduplication key, so the post-commit
 * publish needs it in hand.
 */
export async function insertOutboxEvent(
  client: PoolClient,
  event: OutboxInsert,
): Promise<number> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO core.outbox (event_type, payload)
     VALUES ($1, $2::jsonb)
     RETURNING id::text AS id`,
    [event.eventType, JSON.stringify(event.payload)],
  );

  const id = result.rows[0]?.id;
  if (!id) throw new Error('outbox INSERT returned no row');
  return Number(id);
}

/**
 * Pending events for one tenant, oldest first.
 *
 * `available_at` is the backoff gate: a row that failed to publish is pushed forward so
 * a persistently failing event does not monopolise every sweep. `FOR UPDATE SKIP LOCKED`
 * means two workers sweeping the same tenant take disjoint work instead of racing —
 * without it, the ECS service scaling past one task would double-publish everything.
 */
export async function claimPendingEvents(
  client: PoolClient,
  limit: number,
): Promise<OutboxEvent[]> {
  const result = await client.query<{ id: string; event_type: string; payload: unknown }>(
    `SELECT id::text AS id, event_type, payload
       FROM core.outbox
      WHERE status = 'pending'
        AND available_at <= now()
      ORDER BY id
      LIMIT $1
      FOR UPDATE SKIP LOCKED`,
    [limit],
  );

  return result.rows.map((row) => ({
    id: Number(row.id),
    eventType: row.event_type,
    payload: row.payload,
  }));
}

export async function markPublished(client: PoolClient, ids: readonly number[]): Promise<void> {
  if (ids.length === 0) return;
  await client.query(
    `UPDATE core.outbox
        SET status = 'published', published_at = now(), last_error = NULL
      WHERE id = ANY($1::bigint[])`,
    [ids],
  );
}

/**
 * Records a failed publish and backs the row off.
 *
 * Linear rather than exponential, capped: the failures this sees are almost always a
 * transient SQS or credential problem affecting every row at once, and an exponential
 * curve would push a tenant's whole backlog hours into the future over a blip that
 * lasted seconds.
 */
export async function markFailed(
  client: PoolClient,
  id: number,
  error: string,
  backoffSeconds = 30,
  maxBackoffSeconds = 900,
): Promise<void> {
  await client.query(
    `UPDATE core.outbox
        SET attempts = attempts + 1,
            last_error = $2,
            available_at = now() + make_interval(
              secs => LEAST((attempts + 1) * $3, $4)::double precision
            )
      WHERE id = $1`,
    [id, error.slice(0, 1000), backoffSeconds, maxBackoffSeconds],
  );
}
