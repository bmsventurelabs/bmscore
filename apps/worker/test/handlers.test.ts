/**
 * The worker's handlers, against a real tenant database (Phase 6: "workflow
 * idempotency").
 *
 * `packages/workflows/test/workflow-runner.test.ts` already proves that `startRun`
 * refuses to start a second run for an idempotency key it has seen. That is half the
 * guarantee. The other half lives here, and had no test: **the handler must derive the
 * same key from a redelivered message.** A perfectly idempotent `startRun` protects
 * nothing if the caller hands it a fresh key each time — and redelivery is the normal
 * case, not the exceptional one, so this is the seam that decides whether a duplicate SQS
 * delivery costs nothing or runs a customer's workflow twice.
 *
 * The keys are asserted through their observable effect (one run, not two) rather than by
 * matching the format string, so that changing the format stays free and changing its
 * *stability* does not.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CreateCollectionSchema,
  MetadataCache,
  RecordEngine,
  SchemaManager,
  boundQueryable,
} from '@bmscore/records';
import type { Actor, CollectionMetadata } from '@bmscore/records';
import {
  ApprovalService,
  WorkflowDefinitionSchema,
  WorkflowRunner,
  createTrigger,
  createWorkflow,
  publishVersion,
  saveDraft,
} from '@bmscore/workflows';
import { createLogger } from '@bmscore/shared';
import type { QueueMessage } from '@bmscore/events';
import { TenantNotReadyError } from '@bmscore/tenant-runtime';
import { handleMessage } from '../src/handlers.js';
import type { WorkerContext } from '../src/context.js';
import { createTestTenant, fakeControlPlane, type TestTenant } from './tenant-harness.js';

const actor: Actor = { type: 'system', id: 'test' };
const context = { actor, requestId: 'req_handlers' };

let tenant: TestTenant;
let records: RecordEngine;
let runner: WorkflowRunner;
let workOrders: CollectionMetadata;
let workflowId: number;

function db() {
  return boundQueryable(tenant.connections, tenant.runtime);
}

/** The worker context, wired with the same domain services `buildWorkerContext` uses. */
function workerContext(status: 'active' | 'suspended' = 'active'): WorkerContext {
  return {
    logger: createLogger({}, 'error', () => undefined),
    controlPlane: fakeControlPlane(tenant, status),
    connections: tenant.connections,
    recordEngine: records,
    workflows: runner,
    approvals: new ApprovalService(),
    region: 'af-south-1',
    stage: 'test',
  } as unknown as WorkerContext;
}

async function runCount(): Promise<number> {
  const result = await tenant.client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM core.workflow_runs`,
  );
  return Number(result.rows[0]?.count ?? '0');
}

beforeAll(async () => {
  tenant = await createTestTenant('handlers');

  const metadata = new MetadataCache({ ttlMs: 1 });
  const schema = new SchemaManager({ connections: tenant.connections, metadata });
  records = new RecordEngine({ connections: tenant.connections, metadata });

  // No agent step: the Bedrock account gates are still closed (README, Phase 4 scope
  // notes), and what is under test here is the handler's keying, not a model.
  runner = new WorkflowRunner({
    connections: tenant.connections,
    recordEngine: records,
    agents: { run: () => Promise.reject(new Error('no agent should run in this suite')) },
  });

  workOrders = await schema.createCollection(
    tenant.scope,
    CreateCollectionSchema.parse({
      name: 'Work Orders',
      fields: [
        { name: 'Title', type: 'text', required: true },
        { name: 'Status', type: 'single_select', options: { choices: ['Open', 'Closed'] } },
      ],
    }),
    context,
  );

  const workflow = await createWorkflow(db(), tenant.scope.workspaceId, { key: 'close_order', name: 'Close order' });
  workflowId = workflow.id;

  const definition = WorkflowDefinitionSchema.parse({
    steps: [
      {
        id: 'close',
        type: 'record.update',
        collection: workOrders.key,
        record_id: { $ref: 'trigger.record_id' },
        values: { status: 'Closed' },
        next: null,
      },
    ],
  });

  const version = await saveDraft(db(), workflow.id, definition, actor.id);
  await publishVersion(db(), workflow.id, version.version, tenant.scope);

  await createTrigger(db(), {
    workflowId: workflow.id,
    triggerType: 'record.created',
    config: { collection: workOrders.key },
  });
}, 120_000);

afterAll(async () => {
  await tenant?.teardown();
});

afterEach(async () => {
  await tenant.client.query('DELETE FROM core.workflow_runs');
});

function recordEvent(eventId: number, recordId: string): QueueMessage {
  return {
    type: 'record_event',
    tenantId: tenant.runtime.tenantId,
    organisationId: tenant.runtime.organisationId,
    eventId,
    eventType: 'record.created',
    payload: { collection: workOrders.key, record_id: recordId, actor },
  } as QueueMessage;
}

async function newOrder(title: string): Promise<string> {
  const order = await records.createRecord(
    tenant.scope,
    workOrders.key,
    { title, status: 'Open' },
    context,
  );
  return order.id;
}

describe('record events', () => {
  it('starts a workflow when a trigger matches', async () => {
    const recordId = await newOrder('Belt worn');

    await handleMessage(workerContext(), recordEvent(1, recordId));

    expect(await runCount()).toBe(1);
  });

  it('does not start a second run when SQS redelivers the same event', async () => {
    const recordId = await newOrder('Pump leaking');
    const message = recordEvent(2, recordId);

    // Redelivery is routine: a visibility timeout lapsing, a worker restarting
    // mid-handler, or SQS's at-least-once delivery on any given day.
    await handleMessage(workerContext(), message);
    await handleMessage(workerContext(), message);

    expect(await runCount()).toBe(1);
  });

  it('keys on the outbox event, so a genuinely new event does start a run', async () => {
    const recordId = await newOrder('Filter blocked');

    // The mirror of the test above, and the reason it is not vacuous: a key that never
    // collided would pass that test while breaking the product.
    await handleMessage(workerContext(), recordEvent(3, recordId));
    await handleMessage(workerContext(), recordEvent(4, recordId));

    expect(await runCount()).toBe(2);
  });

  it('keys per trigger, so two triggers on one event both run', async () => {
    const second = await createTrigger(db(), {
      workflowId,
      triggerType: 'record.created',
      config: { collection: workOrders.key },
    });

    try {
      const recordId = await newOrder('Gearbox noisy');
      await handleMessage(workerContext(), recordEvent(5, recordId));

      // One event legitimately fans out to every matching trigger; keying on the event
      // alone would silently drop all but the first.
      expect(await runCount()).toBe(2);
    } finally {
      await db().query(`DELETE FROM core.workflow_triggers WHERE id = $1`, [second.id]);
    }
  });

  it('ignores an event for a collection nothing is watching', async () => {
    const recordId = await newOrder('Unwatched');
    const message = {
      ...recordEvent(6, recordId),
      payload: { collection: 'nothing_watches_this', record_id: recordId, actor },
    } as QueueMessage;

    await handleMessage(workerContext(), message);

    expect(await runCount()).toBe(0);
  });
});

describe('tenant resolution', () => {
  it('refuses to touch a tenant that is not active', async () => {
    const recordId = await newOrder('Suspended tenant');

    // Background work on a suspended or half-provisioned tenant would open connections to
    // a database that may be mid-migration. The message stays on the queue instead.
    await expect(
      handleMessage(workerContext('suspended'), recordEvent(7, recordId)),
    ).rejects.toThrow(TenantNotReadyError);

    expect(await runCount()).toBe(0);
  });

  it('refuses a message naming an organisation the registry does not know', async () => {
    const message = {
      ...recordEvent(8, 'rec_missing'),
      organisationId: 'org_not_registered_anywhere',
    } as QueueMessage;

    // The queue is shared by every tenant, so this resolution is the isolation boundary.
    // An unknown organisation must fail closed, never fall back to some other tenant.
    await expect(handleMessage(workerContext(), message)).rejects.toThrow();
    expect(await runCount()).toBe(0);
  });
});

/**
 * The other half of plan.md §47's separation (Phase 6: "approval resume").
 *
 * The API route records the decision and enqueues; it deliberately does not resume the
 * thread, so that an API task exiting mid-request cannot strand an approved run. That
 * makes the *worker* the only thing that ever resumes one — and `handleWorkflowResume`
 * had no test, so nothing checked that the message the route publishes is one this
 * handler can actually act on.
 */
describe('approval resume', () => {
  let approvalWorkflowKey: string;

  beforeAll(async () => {
    const workflow = await createWorkflow(db(), tenant.scope.workspaceId, {
      key: 'approve_close',
      name: 'Approve then close',
    });
    approvalWorkflowKey = workflow.key;

    const definition = WorkflowDefinitionSchema.parse({
      steps: [
        {
          id: 'ask',
          type: 'approval.request',
          title: 'Close this work order?',
          on_approved: 'close',
          on_rejected: null,
        },
        {
          id: 'close',
          type: 'record.update',
          collection: workOrders.key,
          record_id: { $ref: 'trigger.record_id' },
          values: { status: 'Closed' },
          next: null,
        },
      ],
    });

    const version = await saveDraft(db(), workflow.id, definition, actor.id);
    await publishVersion(db(), workflow.id, version.version, tenant.scope);
  }, 60_000);

  async function parkedRun(): Promise<{ runId: number; recordId: string }> {
    const recordId = await newOrder('Awaiting sign-off');
    const result = await runner.startRun({
      scope: tenant.scope,
      workflowKey: approvalWorkflowKey,
      trigger: { type: 'record.created', collection: workOrders.key, record_id: recordId },
      actor,
      idempotencyKey: `approval:${recordId}`,
    });

    expect(result.status).toBe('waiting');
    return { runId: result.runId, recordId };
  }

  it('resumes a parked run when the decision arrives on the queue', async () => {
    const { runId, recordId } = await parkedRun();

    await handleMessage(workerContext(), {
      type: 'workflow_resume',
      tenantId: tenant.runtime.tenantId,
      organisationId: tenant.runtime.organisationId,
      workflowRunId: runId,
      resume: { status: 'approved', decidedBy: 'user_manager' },
    } as QueueMessage);

    const run = await tenant.client.query<{ status: string }>(
      `SELECT status FROM core.workflow_runs WHERE id = $1`,
      [runId],
    );
    expect(run.rows[0]?.status).toBe('succeeded');

    // The step after the approval actually ran — resuming a thread that then does
    // nothing would look identical in the run table alone.
    const record = await records.getRecord(tenant.scope, workOrders.key, recordId);
    expect(record.fields.status).toBe('Closed');
  }, 90_000);

  it('does not run the approved branch twice when the decision is redelivered', async () => {
    const { runId, recordId } = await parkedRun();
    const decision = {
      type: 'workflow_resume',
      tenantId: tenant.runtime.tenantId,
      organisationId: tenant.runtime.organisationId,
      workflowRunId: runId,
      resume: { status: 'approved', decidedBy: 'user_manager' },
    } as QueueMessage;

    await handleMessage(workerContext(), decision);
    // SQS redelivers; the guard is the `status = 'waiting'` check before a resume, not
    // flow control in the consumer.
    await handleMessage(workerContext(), decision);

    const run = await tenant.client.query<{ status: string }>(
      `SELECT status FROM core.workflow_runs WHERE id = $1`,
      [runId],
    );
    expect(run.rows[0]?.status).toBe('succeeded');

    const record = await records.getRecord(tenant.scope, workOrders.key, recordId);
    expect(record.fields.status).toBe('Closed');
  }, 90_000);

  it('takes the rejected branch when the decision was no', async () => {
    const { runId, recordId } = await parkedRun();

    await handleMessage(workerContext(), {
      type: 'workflow_resume',
      tenantId: tenant.runtime.tenantId,
      organisationId: tenant.runtime.organisationId,
      workflowRunId: runId,
      resume: { status: 'rejected', decidedBy: 'user_manager', note: 'Not yet' },
    } as QueueMessage);

    const record = await records.getRecord(tenant.scope, workOrders.key, recordId);
    // `on_rejected: null` ends the run, so the close step must not have run.
    expect(record.fields.status).toBe('Open');
  }, 90_000);
});

describe('scheduled triggers', () => {
  it('does not start a second run when a schedule fire is redelivered', async () => {
    const scheduled = await createTrigger(db(), {
      workflowId,
      triggerType: 'schedule',
      config: { cron: 'rate(1 day)', timezone: 'UTC' },
    });

    try {
      const fire = {
        type: 'schedule_fire',
        tenantId: tenant.runtime.tenantId,
        organisationId: tenant.runtime.organisationId,
        workflowId,
        triggerId: scheduled.id,
        scheduledTime: '2026-08-24T06:00:00.000Z',
      } as QueueMessage;

      // EventBridge Scheduler can retry a fire; the due time is what makes each
      // occurrence its own event rather than a duplicate of the last.
      await handleMessage(workerContext(), fire);
      await handleMessage(workerContext(), fire);

      expect(await runCount()).toBe(1);

      await handleMessage(workerContext(), {
        ...fire,
        scheduledTime: '2026-08-25T06:00:00.000Z',
      } as QueueMessage);
      expect(await runCount()).toBe(2);
    } finally {
      await db().query(`DELETE FROM core.workflow_triggers WHERE id = $1`, [scheduled.id]);
    }
  });

  it('does nothing when the schedule fires for a trigger that has been deleted', async () => {
    const fire = {
      type: 'schedule_fire',
      tenantId: tenant.runtime.tenantId,
      organisationId: tenant.runtime.organisationId,
      workflowId,
      triggerId: 999_999,
      scheduledTime: '2026-08-24T06:00:00.000Z',
    } as QueueMessage;

    // Deleted or disabled between the schedule firing and this handler running. Nothing
    // to do, and nothing wrong — it must not throw and drive the message to the DLQ.
    await expect(handleMessage(workerContext(), fire)).resolves.toBeUndefined();
    expect(await runCount()).toBe(0);
  });
});
