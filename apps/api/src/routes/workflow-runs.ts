/**
 * Run list and run detail (plan.md §46, lines 1806-1820).
 *
 * Detail answers exactly what §46 asks for: status, trigger, current step, completed
 * steps, agent outputs, approval, waiting state, errors and timings. All of it comes
 * from `core.workflow_runs` and the approval and wait tables rather than from LangGraph's
 * checkpoint — those rows are queryable, and an operator debugging a stuck workflow can
 * read them without a graph scope.
 */
import type { FastifyPluginAsync } from 'fastify';
import { boundQueryable } from '@bmscore/records';
import type { AppContext } from '../context.js';
import { resolveWorkspace } from '../tenant-access.js';

interface OrgParams {
  organisationId: string;
  workspaceKey: string;
}
interface RunParams extends OrgParams {
  runId: string;
}

interface RunQuery {
  workflow_key?: string;
  limit?: string;
}

export const workflowRunRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/workspaces/:workspaceKey/workflow-runs';

    fastify.get<{ Params: OrgParams; Querystring: RunQuery }>(base, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );

      const runs = await context.workflows.listRuns(scope, {
        ...(request.query.workflow_key ? { workflowKey: request.query.workflow_key } : {}),
        ...(request.query.limit ? { limit: Number(request.query.limit) } : {}),
      });

      return { runs };
    });

    fastify.get<{ Params: RunParams }>(`${base}/:runId`, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      const runId = Number(request.params.runId);

      const run = await context.workflows.getRun(scope, runId);
      const db = boundQueryable(context.connections, scope.runtime);

      const [approvals, waits] = await Promise.all([
        db.query(
          `SELECT id::text AS id, step_id, title, description, status, requested_by,
                  decided_by, decision_note, created_at, decided_at
             FROM core.approvals
            WHERE workflow_run_id = $1
            ORDER BY created_at`,
          [runId],
        ),
        db.query(
          `SELECT id::text AS id, step_id, wait_type, wait_key, status, payload,
                  created_at, resolved_at
             FROM core.workflow_waits
            WHERE workflow_run_id = $1
            ORDER BY created_at`,
          [runId],
        ),
      ]);

      // Token spend for any agent.run step in this run — the attribution migration 0005
      // added, and the reason it was worth adding.
      const agentRuns = await db.query(
        `SELECT id::text AS id, model, status, input_tokens, output_tokens, total_tokens,
                error, started_at, completed_at
           FROM core.agent_runs
          WHERE workflow_run_id = $1
          ORDER BY started_at`,
        [runId],
      );

      return {
        run,
        approvals: approvals.rows,
        waits: waits.rows,
        agent_runs: agentRuns.rows,
      };
    });
  };
