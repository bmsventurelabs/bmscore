/**
 * Workflow routes — the builder's backend (plan.md §46, lines 1789-1821).
 *
 * The role split mirrors `agents.ts`: defining and publishing a workflow is an
 * administrative act, because a published workflow writes records and spends model
 * tokens on a schedule nobody is watching. Starting a published one manually is ordinary
 * work any member may do.
 *
 * Publishing a schedule trigger is the one place the API talks to EventBridge Scheduler.
 * It happens here, in the request that made the schedule live, so a failure is reported
 * to the person who caused it rather than disappearing into a queue.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Role } from '@bmscore/control-plane';
import { boundQueryable } from '@bmscore/records';
import { BadRequestError, NotFoundError } from '@bmscore/shared';
import {
  TriggerConfigSchema,
  WORKFLOW_TRIGGER_TYPES,
  WorkflowDefinitionSchema,
  createTrigger,
  createWorkflow,
  deleteTrigger,
  getWorkflowByKey,
  listTriggers,
  listVersions,
  listWorkflows,
  publishVersion,
  saveDraft,
  setTriggerExternalId,
} from '@bmscore/workflows';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { AppContext } from '../context.js';
import { resolveWorkspace } from '../tenant-access.js';

const WORKFLOW_ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

interface OrgParams {
  organisationId: string;
  workspaceKey: string;
}
interface WorkflowParams extends OrgParams {
  workflowKey: string;
}
interface TriggerParams extends WorkflowParams {
  triggerId: string;
}

const CreateWorkflowSchema = z.object({
  key: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/, 'keys start with a letter and use lowercase, digits and _'),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullish(),
});

const SaveDraftSchema = z.object({ definition: WorkflowDefinitionSchema });
const PublishSchema = z.object({ version: z.number().int().min(1) });
const CreateTriggerSchema = z.object({
  trigger_type: z.enum(WORKFLOW_TRIGGER_TYPES),
  config: TriggerConfigSchema.default({}),
  is_enabled: z.boolean().default(true),
});
const RunSchema = z.object({ input: z.record(z.string(), z.unknown()).optional() });

export const workflowRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/workspaces/:workspaceKey/workflows';

    fastify.get<{ Params: OrgParams }>(base, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      return { workflows: await listWorkflows(boundQueryable(context.connections, scope.runtime), scope.workspaceId) };
    });

    fastify.post<{ Params: OrgParams }>(base, auth, async (request, reply) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        WORKFLOW_ADMIN_ROLES,
      );
      const body = CreateWorkflowSchema.parse(request.body);
      const db = boundQueryable(context.connections, scope.runtime);

      const workflow = await createWorkflow(db, scope.workspaceId, {
        key: body.key,
        name: body.name,
        description: body.description ?? null,
      });
      return reply.code(201).send({ workflow });
    });

    /** Everything the editor needs in one response: definition, versions and triggers. */
    fastify.get<{ Params: WorkflowParams }>(`${base}/:workflowKey`, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      const db = boundQueryable(context.connections, scope.runtime);

      const workflow = await getWorkflowByKey(db, request.params.workflowKey, scope.workspaceId);
      const [versions, triggers] = await Promise.all([
        listVersions(db, workflow.id),
        listTriggers(db, workflow.id),
      ]);

      // The editor opens on the newest draft, which is what the author was last working
      // on — not on the published version, which may be several edits behind.
      const latest = versions[0]?.version ?? null;
      const definition =
        latest === null
          ? null
          : ((
              await db.query<{ definition: unknown }>(
                `SELECT definition FROM core.workflow_versions
                  WHERE workflow_id = $1 AND version = $2`,
                [workflow.id, latest],
              )
            ).rows[0]?.definition ?? null);

      return { workflow, versions, triggers, latest_version: latest, definition };
    });

    fastify.post<{ Params: WorkflowParams }>(
      `${base}/:workflowKey/versions`,
      auth,
      async (request, reply) => {
        const { scope, actor } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKFLOW_ADMIN_ROLES,
        );
        const db = boundQueryable(context.connections, scope.runtime);
        const workflow = await getWorkflowByKey(db, request.params.workflowKey, scope.workspaceId);
        const body = SaveDraftSchema.parse(request.body);

        const version = await saveDraft(db, workflow.id, body.definition, actor.id);
        return reply.code(201).send({ version });
      },
    );

    /**
     * Makes a version live, and brings its schedule triggers into being.
     *
     * The schedule is created after the version is published, not before: a schedule
     * that fired against a version that was never made live would run the wrong
     * definition.
     */
    fastify.post<{ Params: WorkflowParams }>(
      `${base}/:workflowKey/publish`,
      auth,
      async (request) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKFLOW_ADMIN_ROLES,
        );
        const db = boundQueryable(context.connections, scope.runtime);
        const workflow = await getWorkflowByKey(db, request.params.workflowKey, scope.workspaceId);
        const body = PublishSchema.parse(request.body);

        await publishVersion(db, workflow.id, body.version, scope);
        await syncSchedules(context, scope, workflow.id);

        return { workflow: await getWorkflowByKey(db, request.params.workflowKey, scope.workspaceId) };
      },
    );

    // -----------------------------------------------------------------------
    // Triggers
    // -----------------------------------------------------------------------

    fastify.post<{ Params: WorkflowParams }>(
      `${base}/:workflowKey/triggers`,
      auth,
      async (request, reply) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKFLOW_ADMIN_ROLES,
        );
        const db = boundQueryable(context.connections, scope.runtime);
        const workflow = await getWorkflowByKey(db, request.params.workflowKey, scope.workspaceId);
        const body = CreateTriggerSchema.parse(request.body);

        // Each trigger type needs something different from its config, and a trigger
        // that can never fire is worse than a rejected one — it looks configured.
        if (body.trigger_type === 'schedule' && !body.config.schedule_expression) {
          throw new BadRequestError('A schedule trigger needs a schedule_expression.');
        }
        if (
          (body.trigger_type === 'record.created' || body.trigger_type === 'record.updated') &&
          !body.config.collection
        ) {
          throw new BadRequestError(`A ${body.trigger_type} trigger needs a collection.`);
        }

        const trigger = await createTrigger(db, {
          workflowId: workflow.id,
          triggerType: body.trigger_type,
          config: body.config,
          isEnabled: body.is_enabled,
        });

        await syncSchedules(context, scope, workflow.id);
        return reply.code(201).send({ trigger });
      },
    );

    fastify.delete<{ Params: TriggerParams }>(
      `${base}/:workflowKey/triggers/:triggerId`,
      auth,
      async (request, reply) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKFLOW_ADMIN_ROLES,
        );
        const db = boundQueryable(context.connections, scope.runtime);
        const workflow = await getWorkflowByKey(db, request.params.workflowKey, scope.workspaceId);

        const triggerId = Number(request.params.triggerId);
        const existing = (await listTriggers(db, workflow.id)).find((t) => t.id === triggerId);
        if (!existing) throw new NotFoundError(`No such trigger: ${request.params.triggerId}`);

        // Remove the schedule before the row, so a failure leaves a trigger that still
        // owns its schedule rather than an orphaned schedule with nothing pointing at it.
        if (existing.externalId) {
          await context.scheduleManager.remove(existing.externalId);
        }
        await deleteTrigger(db, triggerId);

        return reply.code(204).send();
      },
    );

    // -----------------------------------------------------------------------
    // Manual runs
    // -----------------------------------------------------------------------

    fastify.post<{ Params: WorkflowParams }>(
      `${base}/:workflowKey/run`,
      auth,
      async (request, reply) => {
        const { scope, actor } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        const body = RunSchema.parse(request.body ?? {});

        // No idempotency key: starting the same workflow twice by hand is a legitimate
        // thing for a person to want (plan.md §32 lists `manual` as a first-class trigger).
        const result = await context.workflows.startRun({
          scope,
          workflowKey: request.params.workflowKey,
          trigger: { type: 'manual', ...(body.input ? { input: body.input } : {}) },
          actor,
          requestId: String(request.id),
        });

        return reply.code(202).send(result);
      },
    );
  };

/**
 * Brings EventBridge into line with the workflow's schedule triggers.
 *
 * Called after publish and after a trigger changes. Upserting by a name derived from the
 * trigger id means republishing updates the existing schedule rather than adding a
 * second one that fires the same automation twice.
 */
async function syncSchedules(
  context: AppContext,
  scope: WorkspaceScope,
  workflowId: number,
): Promise<void> {
  const db = boundQueryable(context.connections, scope.runtime);
  const triggers = await listTriggers(db, workflowId);

  for (const trigger of triggers) {
    if (trigger.triggerType !== 'schedule') continue;

    if (!trigger.isEnabled || !trigger.config.schedule_expression) {
      if (trigger.externalId) {
        await context.scheduleManager.remove(trigger.externalId);
        await setTriggerExternalId(db, trigger.id, null);
      }
      continue;
    }

    const name = await context.scheduleManager.upsert(
      {
        organisationId: scope.runtime.organisationId,
        tenantId: scope.runtime.tenantId,
        workflowId,
        triggerId: trigger.id,
      },
      trigger.config.schedule_expression,
      trigger.config.timezone,
    );

    await setTriggerExternalId(db, trigger.id, name);
  }
}
