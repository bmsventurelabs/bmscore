/**
 * Reading and writing the bell.
 *
 * The whole service is four operations — deliver, list, count, mark read — and the only
 * one with any subtlety is the first. Two rules hold across all of them:
 *
 *   **A read is filtered by recipient *and* by reachable workspace.** Addressing a row
 *   to a `user_id` is not enough on its own: somebody removed from Sales must stop
 *   seeing Sales' notifications, and the rows are still addressed to them. §1.11 says
 *   workspace separation is enforced by application code carrying a predicate, and this
 *   is one of the places that carries it.
 *
 *   **Delivery never fails its caller.** A notification is a courtesy attached to
 *   something that already happened — an approval that parked, a run that failed. If
 *   writing the bell entry throws, the thing it is about has still happened and must not
 *   be rolled back or reported as a failure because of it.
 */
import type { Queryable } from '@bmscore/records';
import type { Logger } from '@bmscore/shared';
import {
  NotificationKindSchema,
  type NewNotification,
  type Notification,
  type NotificationPage,
} from './types.js';

interface NotificationRow {
  id: string;
  workspace_id: string | null;
  user_id: string;
  kind: string;
  title: string;
  body: string | null;
  link: string | null;
  resource_type: string | null;
  resource_id: string | null;
  read_at: Date | null;
  created_at: Date;
}

const SELECT_LIST = `
  SELECT id::text           AS id,
         workspace_id::text AS workspace_id,
         user_id,
         kind,
         title,
         body,
         link,
         resource_type,
         resource_id,
         read_at,
         created_at
    FROM core.notifications n`;

function toNotification(row: NotificationRow): Notification {
  return {
    id: row.id,
    workspaceId: row.workspace_id === null ? null : Number(row.workspace_id),
    userId: row.user_id,
    // Parsed rather than cast. A kind the running code does not know about means the
    // database is ahead of the deployment, and rendering it would produce a bell entry
    // with no icon and a link nothing handles.
    kind: NotificationKindSchema.parse(row.kind),
    title: row.title,
    body: row.body,
    link: row.link,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    readAt: row.read_at,
    createdAt: row.created_at,
  };
}

/**
 * The workspace predicate every read carries.
 *
 * Organisation-level rows (`workspace_id IS NULL`) are always visible to their
 * recipient; workspace rows only while the recipient can still reach that workspace.
 * An empty reachable list therefore still shows organisation news, which is correct
 * for somebody who belongs to the organisation and to none of its departments.
 */
function workspaceScope(reachableWorkspaceIds: readonly number[], placeholder: string): string {
  if (reachableWorkspaceIds.length === 0) return 'n.workspace_id IS NULL';
  return `(n.workspace_id IS NULL OR n.workspace_id = ANY(${placeholder}))`;
}

export interface DeliverOptions {
  logger?: Logger;
}

export class NotificationService {
  /**
   * Writes one notification per recipient.
   *
   * `ON CONFLICT DO NOTHING` against the dedupe index is what makes this safe to call
   * from a worker consuming an at-least-once queue: the second delivery of the same
   * approval writes nothing rather than a second bell entry.
   *
   * Recipients are written in one statement rather than a loop, because the common case
   * is "everybody in this workspace" and a round trip per person turns a five-person
   * team into five round trips on a path that is already incidental to the request.
   */
  async deliver(
    db: Queryable,
    notifications: readonly NewNotification[],
    options: DeliverOptions = {},
  ): Promise<number> {
    if (notifications.length === 0) return 0;

    const values: unknown[] = [];
    const tuples = notifications.map((notification) => {
      const start = values.length;
      values.push(
        notification.workspaceId,
        notification.userId,
        notification.kind,
        notification.title,
        notification.body ?? null,
        notification.link ?? null,
        notification.resourceType ?? null,
        notification.resourceId ?? null,
        notification.dedupeKey ?? null,
      );
      const placeholders = Array.from({ length: 9 }, (_, index) => `$${start + index + 1}`);
      return `(${placeholders.join(', ')})`;
    });

    try {
      const result = await db.query(
        `INSERT INTO core.notifications
           (workspace_id, user_id, kind, title, body, link, resource_type, resource_id, dedupe_key)
         VALUES ${tuples.join(', ')}
         ON CONFLICT DO NOTHING`,
        values,
      );
      return result.rowCount ?? 0;
    } catch (error) {
      // Swallowed, loudly. See the file header: the thing this is about has already
      // happened, and failing it now would trade a missing bell entry for a rolled-back
      // approval.
      options.logger?.error('could not deliver notifications', {
        error,
        count: notifications.length,
      });
      return 0;
    }
  }

  /** The bell's contents and its badge, in one round trip each. */
  async list(
    db: Queryable,
    input: {
      userId: string;
      reachableWorkspaceIds: readonly number[];
      limit?: number;
      unreadOnly?: boolean;
    },
  ): Promise<NotificationPage> {
    const limit = input.limit ?? 30;
    const values: unknown[] = [input.userId];
    const scope =
      input.reachableWorkspaceIds.length === 0
        ? workspaceScope([], '')
        : workspaceScope(input.reachableWorkspaceIds, `$${values.push([...input.reachableWorkspaceIds])}`);

    const unreadClause = input.unreadOnly ? ' AND n.read_at IS NULL' : '';

    const rows = await db.query<NotificationRow>(
      `${SELECT_LIST}
        WHERE n.user_id = $1
          AND ${scope}${unreadClause}
        ORDER BY n.created_at DESC, n.id DESC
        LIMIT $${values.push(limit)}`,
      values,
    );

    return {
      notifications: rows.rows.map(toNotification),
      unread: await this.unreadCount(db, input),
    };
  }

  async unreadCount(
    db: Queryable,
    input: { userId: string; reachableWorkspaceIds: readonly number[] },
  ): Promise<number> {
    const values: unknown[] = [input.userId];
    const scope =
      input.reachableWorkspaceIds.length === 0
        ? workspaceScope([], '')
        : workspaceScope(input.reachableWorkspaceIds, `$${values.push([...input.reachableWorkspaceIds])}`);

    const result = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM core.notifications n
        WHERE n.user_id = $1
          AND n.read_at IS NULL
          AND ${scope}`,
      values,
    );

    return Number(result.rows[0]?.count ?? '0');
  }

  /**
   * Marks one notification, or all of them, read.
   *
   * `user_id = $1` is in the WHERE of both, and is the only thing standing between a
   * caller and somebody else's bell — the id alone is a bigint anybody could guess.
   */
  async markRead(
    db: Queryable,
    input: { userId: string; notificationId?: string },
  ): Promise<number> {
    if (input.notificationId !== undefined) {
      if (!/^\d+$/.test(input.notificationId)) return 0;
      const result = await db.query(
        `UPDATE core.notifications
            SET read_at = now()
          WHERE id = $1 AND user_id = $2 AND read_at IS NULL`,
        [input.notificationId, input.userId],
      );
      return result.rowCount ?? 0;
    }

    const result = await db.query(
      `UPDATE core.notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`,
      [input.userId],
    );
    return result.rowCount ?? 0;
  }
}
