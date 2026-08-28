/**
 * The bell.
 *
 * Organisation-scoped, like Activity and Approvals and for the same reason: the rows
 * live in the tenant's own database, because a notification carries tenant content and
 * `plan.md` line 223 keeps that out of the shared control plane. Switching organisations
 * switches the bell, which is the honest consequence rather than a limitation to be
 * worked around.
 *
 * Reads are filtered by recipient **and** by reachable workspace. Addressing a row to a
 * `user_id` is not sufficient on its own — somebody removed from a workspace must stop
 * seeing its notifications, and the rows are still addressed to them. §1.11 puts that
 * predicate in application code, so it is carried here and in `NotificationService`.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { boundQueryable } from '@bmscore/records';
import { listWorkspacesForUser } from '@bmscore/workspaces';
import { canAdministerOrganisation } from '@bmscore/control-plane';
import type { AppContext } from '../context.js';
import { requireUser } from '../plugins/auth.js';
import { resolveTenant } from '../tenant-access.js';

const MarkReadBody = z
  .object({
    /** Omit to mark everything read — the "clear the badge" action. */
    notification_id: z.string().regex(/^\d+$/).optional(),
  })
  .strict();

interface OrgParams {
  organisationId: string;
}

export const notificationRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/notifications';

    /**
     * What is in the bell, and the number on the badge.
     *
     * The badge is rendered on every page of the app, so this is one of the few reads
     * that has to stay cheap as the table grows — hence the partial index on unread in
     * migration 0009, and hence a `limit` rather than a cursor: a bell is a glance, not
     * a history, and Activity is where the history already lives.
     */
    fastify.get<{ Params: OrgParams; Querystring: { unread?: string; limit?: string } }>(
      base,
      auth,
      async (request) => {
        const user = requireUser(request);
        const { runtime, role } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
        );

        const db = boundQueryable(context.connections, runtime);
        const reachable = await listWorkspacesForUser(
          db,
          user.userId,
          canAdministerOrganisation(role),
        );

        const page = await context.notifications.list(db, {
          userId: user.userId,
          reachableWorkspaceIds: reachable.map((workspace) => workspace.id),
          unreadOnly: request.query.unread === 'true',
          limit: Math.min(Number(request.query.limit ?? '30') || 30, 100),
        });

        return {
          notifications: page.notifications.map((notification) => ({
            id: notification.id,
            kind: notification.kind,
            title: notification.title,
            body: notification.body,
            link: notification.link,
            read: notification.readAt !== null,
            created_at: notification.createdAt.toISOString(),
          })),
          unread: page.unread,
        };
      },
    );

    /**
     * Marks one read, or all of them.
     *
     * `user_id` is in the WHERE of both statements and is the only thing between a
     * caller and somebody else's bell — the id is a bigint anybody could guess, so it
     * is never the sole predicate.
     */
    fastify.post<{ Params: OrgParams; Body: unknown }>(`${base}/read`, auth, async (request) => {
      const user = requireUser(request);
      const { runtime } = await resolveTenant(context, request, request.params.organisationId);
      const body = MarkReadBody.parse(request.body ?? {});

      const marked = await context.notifications.markRead(
        boundQueryable(context.connections, runtime),
        {
          userId: user.userId,
          ...(body.notification_id === undefined ? {} : { notificationId: body.notification_id }),
        },
      );

      return { marked };
    });
  };
