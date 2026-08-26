/**
 * The approval inbox (plan.md §47, lines 1824-1846).
 *
 * `POST /:id/decide` does two things and deliberately not a third: it records the
 * decision, and it enqueues a `workflow_resume` message. It does **not** resume the
 * LangGraph thread itself.
 *
 * That separation is what makes line 1844's "action resumes the stored thread" survive
 * reality. Resuming can run agents and write records, and it can take a while; doing it
 * inside this request would mean an API task that exits — a deployment, a scale-in, a
 * crash — leaves a run that was approved but never resumed, with nothing left to retry
 * it. Handing the work to the queue makes the retry SQS's job, and the acceptance
 * scenario's "worker may restart" a property rather than a hope.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { boundQueryable } from '@bmscore/records';
import type { AppContext } from '../context.js';
import { resolveWorkspace } from '../tenant-access.js';

interface OrgParams {
  organisationId: string;
  workspaceKey: string;
}
interface ApprovalParams extends OrgParams {
  approvalId: string;
}
interface ApprovalQuery {
  status?: 'pending' | 'approved' | 'rejected';
  limit?: string;
}

const DecideSchema = z.object({
  status: z.enum(['approved', 'rejected']),
  note: z.string().max(2000).optional(),
});

export const approvalRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/workspaces/:workspaceKey/approvals';

    fastify.get<{ Params: OrgParams; Querystring: ApprovalQuery }>(base, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      const db = boundQueryable(context.connections, scope.runtime);

      return {
        approvals: await context.approvals.list(db, scope.workspaceId, {
          ...(request.query.status ? { status: request.query.status } : {}),
          ...(request.query.limit ? { limit: Number(request.query.limit) } : {}),
        }),
      };
    });

    fastify.post<{ Params: ApprovalParams }>(
      `${base}/:approvalId/decide`,
      auth,
      async (request, reply) => {
        const { scope, actor } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        const db = boundQueryable(context.connections, scope.runtime);
        const body = DecideSchema.parse(request.body);

        // Recorded first. If the enqueue below fails, the decision still stands and the
        // run stays parked — recoverable. The reverse order could resume a run against
        // a decision that was never persisted.
        const result = await context.approvals.decide(db, scope.workspaceId, Number(request.params.approvalId), {
          status: body.status,
          decidedBy: actor.id,
          ...(body.note ? { note: body.note } : {}),
        });

        if (result.workflowRunId !== null) {
          await context.eventPublisher.publish({
            type: 'workflow_resume',
            tenantId: scope.tenantId,
            organisationId: scope.organisationId,
            workflowRunId: result.workflowRunId,
            resume: {
              status: body.status,
              decidedBy: actor.id,
              ...(body.note ? { note: body.note } : {}),
            },
          });
        }

        // 202: the decision is recorded, the workflow resumes shortly.
        return reply.code(202).send({ approval: result.approval });
      },
    );
  };
