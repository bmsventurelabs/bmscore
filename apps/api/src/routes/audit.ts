/**
 * The security log, and the quota figures beside it.
 *
 * `core.audit_events` has been written transactionally since migration `0001` and read
 * by nothing. This is the read side, and it is purely additive — no writer changes, no
 * migration.
 *
 * **Named "security log", not "activity".** `/activity` already means *workflow runs* in
 * this product, and a second page called the same thing would be a coin-flip for anybody
 * looking for either. The roadmap called that out before either existed.
 *
 * **Organisation admin, and workspace-scoped.** Reading who deleted what is an
 * administrative act; and within it, `readAuditEvents` still filters by the workspaces
 * the caller may reach, so an organisation admin sees everything (they are implicitly
 * admin in every workspace) while nobody else can read another department's history.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  auditActions,
  boundQueryable,
  readAuditEvents,
  readExecutionUsage,
} from '@bmscore/records';
import { listWorkspacesForUser } from '@bmscore/workspaces';
import { SUBSCRIPTION_PLANS, canAdministerOrganisation } from '@bmscore/control-plane';
import { ForbiddenError } from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { requireUser } from '../plugins/auth.js';
import { resolveTenant } from '../tenant-access.js';

const AuditQuery = z
  .object({
    /** Exact (`record.deleted`) or a family (`collection.`). */
    action: z.string().max(64).optional(),
    actor: z.string().max(128).optional(),
    resource_type: z.string().max(64).optional(),
    resource_id: z.string().max(256).optional(),
    cursor_at: z.string().datetime().optional(),
    cursor_id: z.string().regex(/^\d+$/).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .partial();

interface OrgParams {
  organisationId: string;
}

export const auditRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId';

    fastify.get<{ Params: OrgParams; Querystring: unknown }>(
      `${base}/security-log`,
      auth,
      async (request) => {
        const user = requireUser(request);
        const { runtime, role } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
        );

        if (!canAdministerOrganisation(role)) {
          throw new ForbiddenError('Requires admin role');
        }

        const query = AuditQuery.parse(request.query ?? {});
        const db = boundQueryable(context.connections, runtime);
        const reachable = await listWorkspacesForUser(db, user.userId, true);
        const workspaceIds = reachable.map((workspace) => workspace.id);

        const [page, actions] = await Promise.all([
          readAuditEvents(db, {
            workspaceIds,
            ...(query.action ? { action: query.action } : {}),
            ...(query.actor ? { actorId: query.actor } : {}),
            ...(query.resource_type ? { resourceType: query.resource_type } : {}),
            ...(query.resource_id ? { resourceId: query.resource_id } : {}),
            ...(query.cursor_at && query.cursor_id
              ? { cursor: { createdAt: query.cursor_at, id: query.cursor_id } }
              : {}),
            ...(query.limit ? { limit: query.limit } : {}),
          }),
          auditActions(db, workspaceIds),
        ]);

        const byWorkspace = new Map(reachable.map((workspace) => [workspace.id, workspace.key]));

        return {
          events: page.events.map((event) => ({
            id: event.id,
            // The key, not the id — the browser addresses workspaces by key everywhere
            // else, and an id here would be the one place it did not.
            workspace: event.workspaceId === null ? null : (byWorkspace.get(event.workspaceId) ?? null),
            actor_type: event.actorType,
            actor_id: event.actorId,
            action: event.action,
            resource_type: event.resourceType,
            resource_id: event.resourceId,
            metadata: event.metadata,
            request_id: event.requestId,
            created_at: event.createdAt.toISOString(),
          })),
          next_cursor: page.nextCursor,
          actions,
        };
      },
    );

    /**
     * What the tenant is using of what its plan allows.
     *
     * The `TenantExecutionPolicy` figures — concurrent runs against the cap — which is
     * what makes a quota bar able to display something true. `decisions.md` §5 has said
     * since Phase 3 that "until it exists, quota bars have nothing true to display";
     * this is the route that changes that.
     *
     * Readable by any member. It is a fact about the plan they are working under, and
     * being refused a number that explains why a run was rejected would be worse than
     * showing it.
     */
    fastify.get<{ Params: OrgParams }>(`${base}/quota`, auth, async (request) => {
      const { runtime } = await resolveTenant(context, request, request.params.organisationId);
      const plan = SUBSCRIPTION_PLANS[runtime.planKey];

      const db = boundQueryable(context.connections, runtime);
      const [execution, workspaces] = await Promise.all([
        readExecutionUsage(db, plan.limits),
        db.query<{ count: string }>(`SELECT count(*)::text AS count FROM core.workspaces`),
      ]);

      return {
        plan_key: runtime.planKey,
        plan_name: plan.name,
        quotas: {
          agent_runs: execution.agentRuns,
          workflow_runs: execution.workflowRuns,
          workspaces: {
            running: Number(workspaces.rows[0]?.count ?? '0'),
            limit: plan.limits.workspaces,
          },
        },
      };
    });
  };
