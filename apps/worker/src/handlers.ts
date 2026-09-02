/**
 * What the worker does with each kind of queue message (plan.md §37, lines 1513-1536).
 *
 * Every handler resolves its own TenantRuntime from the organisation id on the message
 * and does all its work through that runtime. The queue is shared across every tenant,
 * so this resolution is the isolation boundary: a message names an organisation, and
 * the registry decides which database and bucket that means. Nothing downstream takes a
 * tenant identifier on trust.
 *
 * Handlers are idempotent because SQS redelivers — on a visibility timeout, on a worker
 * crash mid-handler, and at least once by design. Redelivery is the normal case, not the
 * exceptional one, and the guards are in the database (`workflow_runs.idempotency_key`,
 * the `status = 'waiting'` check before a resume) rather than in flow control here.
 */
import { resolveSystemScope } from '@bmscore/workspaces';
import type { Actor } from '@bmscore/records';
import { boundQueryable } from '@bmscore/records';
import { findMatchingTriggers } from '@bmscore/workflows';
import type {
  QueueMessage,
  RecordEventMessage,
  ScheduleFireMessage,
  WorkflowResumeMessage,
} from '@bmscore/events';
import type { WorkerContext } from './context.js';
import { runtimeFor } from './runtime.js';
import { handleChannelMessage } from './channel-handler.js';

/** Work the platform initiates on its own behalf (plan.md §48 lists it as an actor). */
const SYSTEM_ACTOR: Actor = { type: 'system', id: 'worker' };

export async function handleMessage(context: WorkerContext, message: QueueMessage): Promise<void> {
  switch (message.type) {
    case 'record_event':
      return handleRecordEvent(context, message);
    case 'schedule_fire':
      return handleScheduleFire(context, message);
    case 'workflow_resume':
      return handleWorkflowResume(context, message);
    case 'channel_message':
      return handleChannelMessage(context, message);
    default:
      // Exhaustive by construction. `handleMessage` is `async`, so falling off the end
      // would return `Promise<undefined>` — assignable to `Promise<void>` — and a new
      // `QueueMessage` variant would be silently dropped rather than failing to compile.
      // This makes the compiler name the variant nobody handled.
      return assertNeverMessage(message);
  }
}

function assertNeverMessage(message: never): never {
  throw new Error(`Unhandled queue message: ${JSON.stringify(message)}`);
}

/**
 * A record changed.
 *
 * Two independent things can care, and both are checked: a trigger may want to start a
 * workflow, and a parked run may have been waiting for exactly this change. They are not
 * alternatives — a single update can legitimately do both.
 */
async function handleRecordEvent(
  context: WorkerContext,
  message: RecordEventMessage,
): Promise<void> {
  const runtime = await runtimeFor(context.controlPlane, message.organisationId);
  const db = boundQueryable(context.connections, runtime);
  // The worker has no user, so there is no membership to check — but it is still bound
  // by the workspace's shares, because a workflow running unattended writes wherever its
  // steps reach. The workspace comes from the event itself rather than being guessed:
  // the mutation that produced it knew which workspace it was in.
  const scope = await resolveSystemScope(db, runtime, message.payload.workspace_id);
  const { collection, record_id: recordId, fields } = message.payload;

  const triggers = await findMatchingTriggers(
    db,
    scope.workspaceId,
    message.eventType,
    collection,
    fields ?? [],
  );

  for (const trigger of triggers) {
    const workflow = await context.connections.query<{ key: string }>(
      runtime,
      `SELECT key FROM core.workflows WHERE id = $1 AND workspace_id = $2`,
      [trigger.workflowId, scope.workspaceId],
    );
    const key = workflow.rows[0]?.key;
    if (!key) continue;

    const result = await context.workflows.startRun({
      scope,
      workflowKey: key,
      trigger: {
        type: message.eventType,
        collection,
        record_id: recordId,
        ...(fields ? { fields: [...fields] } : {}),
        actor: message.payload.actor,
      },
      actor: SYSTEM_ACTOR,
      // The outbox row id is what makes a redelivery a no-op rather than a second run.
      idempotencyKey: `wf:${String(trigger.workflowId)}:trg:${String(trigger.id)}:outbox:${String(message.eventId)}`,
    });

    context.logger.info('workflow triggered by record event', {
      tenant_id: runtime.tenantId,
      workflow_key: key,
      workflow_run_id: result.runId,
      started: result.started,
    });
  }

  const resumed = await context.workflows.evaluateWaits(
    scope,
    { collection, recordId, ...(fields ? { fields } : {}) },
    SYSTEM_ACTOR,
  );

  if (resumed > 0) {
    context.logger.info('resumed runs waiting on this record', {
      tenant_id: runtime.tenantId,
      collection,
      record_id: recordId,
      resumed,
    });
  }
}

/** EventBridge Scheduler fired a scheduled trigger (plan.md §32, lines 1348-1364). */
async function handleScheduleFire(
  context: WorkerContext,
  message: ScheduleFireMessage,
): Promise<void> {
  const runtime = await runtimeFor(context.controlPlane, message.organisationId);

  // The workspace comes from the workflow the trigger belongs to — one extra column on a
  // query that already had to run, rather than a guess.
  const workflow = await context.connections.query<{ key: string; workspace_id: string }>(
    runtime,
    `SELECT w.key, w.workspace_id::text AS workspace_id
       FROM core.workflows w
       JOIN core.workflow_triggers t ON t.workflow_id = w.id
      WHERE t.id = $1 AND t.is_enabled AND w.is_enabled`,
    [message.triggerId],
  );

  const key = workflow.rows[0]?.key;
  if (!key) {
    // The trigger was deleted or disabled between the schedule firing and this handler
    // running. Nothing to do, and nothing wrong.
    context.logger.info('schedule fired for a trigger that is gone or disabled', {
      tenant_id: runtime.tenantId,
      trigger_id: message.triggerId,
    });
    return;
  }

  const scope = await resolveSystemScope(
    boundQueryable(context.connections, runtime),
    runtime,
    Number(workflow.rows[0]?.workspace_id),
  );

  const result = await context.workflows.startRun({
    scope,
    workflowKey: key,
    trigger: { type: 'schedule', scheduled_time: message.scheduledTime },
    actor: SYSTEM_ACTOR,
    // Scheduler can retry a fire; the due time makes each occurrence its own event.
    idempotencyKey: `wf:${String(message.workflowId)}:trg:${String(message.triggerId)}:fire:${message.scheduledTime}`,
  });

  context.logger.info('scheduled workflow started', {
    tenant_id: runtime.tenantId,
    workflow_key: key,
    workflow_run_id: result.runId,
    started: result.started,
  });
}

/**
 * A human decided an approval; resume the run that was parked on it.
 *
 * This happens here rather than in the API route that recorded the decision, so that a
 * parked run outlives any single process — which is exactly what the Phase 4 acceptance
 * scenario means by "worker may restart" (plan.md line 2478).
 */
async function handleWorkflowResume(
  context: WorkerContext,
  message: WorkflowResumeMessage,
): Promise<void> {
  const runtime = await runtimeFor(context.controlPlane, message.organisationId);

  // Resolved through the run's own workflow, so a resume always lands in the workspace
  // the run started in.
  const db = boundQueryable(context.connections, runtime);
  const owner = await db.query<{ workspace_id: string }>(
    `SELECT w.workspace_id::text AS workspace_id
       FROM core.workflow_runs r
       JOIN core.workflows w ON w.id = r.workflow_id
      WHERE r.id = $1`,
    [message.workflowRunId],
  );
  const workspaceId = owner.rows[0]?.workspace_id;
  if (!workspaceId) {
    context.logger.info('resume for a workflow run that no longer exists', {
      tenant_id: runtime.tenantId,
      workflow_run_id: message.workflowRunId,
    });
    return;
  }

  const scope = await resolveSystemScope(db, runtime, Number(workspaceId));

  const status = await context.workflows.resumeRun(
    scope,
    message.workflowRunId,
    message.resume,
    SYSTEM_ACTOR,
  );

  context.logger.info('workflow resumed after approval', {
    tenant_id: runtime.tenantId,
    workflow_run_id: message.workflowRunId,
    decision: message.resume.status,
    status,
  });
}
