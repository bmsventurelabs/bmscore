/**
 * The workflow engine against real PostgreSQL and real LangGraph checkpoints.
 *
 * These encode Phase 4's acceptance scenario (plan.md lines 2461-2489) as executable
 * checks. The agent step is driven by a stub `AgentRunner` rather than a live model, for
 * the reason Appendix C8 gives: a model is free to decline, and a green run that proves
 * only "the model chose not to act" is worse than no test.
 *
 * The properties that matter:
 *
 *   1. an approval parks the run durably, and the process may be replaced while parked;
 *   2. approving resumes the *same* thread and finishes the work;
 *   3. re-running the interrupted node does not duplicate its approval row;
 *   4. a redelivered trigger event does not start a second run.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MetadataCache,
  RecordEngine,
  SchemaManager,
  CreateCollectionSchema,
} from '@bmscore/records';
import type { Actor, CollectionMetadata } from '@bmscore/records';
import { boundQueryable } from '@bmscore/records';
import { WorkflowRunner } from '../src/workflow-runner.js';
import { ApprovalService } from '../src/approval-service.js';
import { createWorkflow, publishVersion, saveDraft } from '../src/repository.js';
import { WorkflowDefinitionSchema } from '../src/definition.js';
import type { AgentRunner } from '../src/types.js';
import { createTestTenant, type TestTenant } from './test-db.js';

const actor: Actor = { type: 'workflow', id: 'workflow_test' };
const context = { actor, requestId: 'req_wf' };

/** Records what it was asked and returns a fixed answer. */
const agentCalls: { agentKey: string; message: string; workflowRunId?: number }[] = [];
const agents: AgentRunner = {
  run(request, message) {
    agentCalls.push({
      agentKey: request.agentKey,
      message,
      ...(request.workflowRunId === undefined ? {} : { workflowRunId: request.workflowRunId }),
    });
    return Promise.resolve({
      text: 'Critical',
      usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
      runId: 0,
    });
  },
};

let tenant: TestTenant;
let runner: WorkflowRunner;
let approvals: ApprovalService;
let records: RecordEngine;
let workOrders: CollectionMetadata;

function db() {
  return boundQueryable(tenant.connections, tenant.runtime);
}

beforeAll(async () => {
  tenant = await createTestTenant('runner');
  const metadata = new MetadataCache({ ttlMs: 1 });
  const schema = new SchemaManager({ connections: tenant.connections, metadata });
  records = new RecordEngine({ connections: tenant.connections, metadata });
  approvals = new ApprovalService();
  runner = new WorkflowRunner({ connections: tenant.connections, recordEngine: records, agents });

  workOrders = await schema.createCollection(
    tenant.scope,
    CreateCollectionSchema.parse({
      name: 'Work Orders',
      fields: [
        { name: 'Title', type: 'text', required: true },
        { name: 'Priority', type: 'single_select', options: { choices: ['Low', 'Critical'] } },
        { name: 'Status', type: 'single_select', options: { choices: ['Open', 'Closed'] } },
      ],
    }),
    context,
  );
}, 90_000);

afterAll(async () => {
  await tenant?.teardown();
});

/** Triage → condition → approval → close. The acceptance scenario, in miniature. */
async function publishTriageWorkflow(key: string): Promise<void> {
  // The agent runner is stubbed in this suite — what is under test is parking and
  // resuming, not a model — but publishing now validates that every referenced agent
  // actually exists and is reachable, so the row has to be real even though nothing
  // ever runs it.
  await tenant.client.query(
    `INSERT INTO core.agents (workspace_id, key, name, status, agent_type)
     VALUES ($1, 'maintenance_coordinator', 'Maintenance Coordinator', 'published', 'standard')
     ON CONFLICT (workspace_id, key) DO NOTHING`,
    [tenant.scope.workspaceId],
  );

  const workflow = await createWorkflow(db(), tenant.scope.workspaceId, { key, name: 'Fault triage' });

  const definition = WorkflowDefinitionSchema.parse({
    steps: [
      {
        id: 'triage',
        type: 'agent.run',
        agent_key: 'maintenance_coordinator',
        message: { $ref: 'trigger.record_id' },
        next: 'is_critical',
      },
      {
        id: 'is_critical',
        type: 'condition',
        when: { left: { $ref: 'triage.text' }, op: 'eq', right: 'Critical' },
        if_true: 'ask_manager',
        if_false: null,
      },
      {
        id: 'ask_manager',
        type: 'approval.request',
        title: 'Close this critical work order?',
        on_approved: 'close',
        on_rejected: null,
      },
      {
        id: 'close',
        type: 'record.update',
        collection: workOrders.key,
        record_id: { $ref: 'trigger.record_id' },
        values: { status: 'Closed' },
      },
    ],
  });

  const version = await saveDraft(db(), workflow.id, definition, 'tester');
  await publishVersion(db(), workflow.id, version.version, tenant.scope);
}

describe('approval interrupt and resume', () => {
  it('parks the run, survives a restart, then resumes the same thread', async () => {
    await publishTriageWorkflow('triage');

    const order = await records.createRecord(
      tenant.scope,
      workOrders.key,
      { title: 'Pump failure', priority: 'Critical', status: 'Open' },
      context,
    );

    const started = await runner.startRun({
      scope: tenant.scope,
      workflowKey: 'triage',
      trigger: { type: 'record.created', collection: workOrders.key, record_id: order.id },
      actor,
      idempotencyKey: 'outbox:1',
    });

    expect(started.started).toBe(true);
    expect(started.status).toBe('waiting');
    expect(agentCalls.at(-1)?.workflowRunId).toBe(started.runId);

    // The pending approval exists and names the step that raised it.
    const pending = await approvals.list(db(), tenant.scope.workspaceId, { status: 'pending' });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.stepId).toBe('ask_manager');
    expect(pending[0]?.workflowRunId).toBe(started.runId);

    // The work order is untouched while the run waits.
    const midway = await records.getRecord(tenant.scope, workOrders.key, order.id);
    expect(midway.fields.status).toBe('Open');

    // A worker restart: nothing about the parked run lives in this object's memory, so
    // a brand-new runner must be able to pick it up.
    const restarted = new WorkflowRunner({
      connections: tenant.connections,
      recordEngine: records,
      agents,
    });

    const decision = await approvals.decide(db(), tenant.scope.workspaceId, pending[0]!.id, {
      status: 'approved',
      decidedBy: 'manager@example.com',
      note: 'Go ahead',
    });
    expect(decision.workflowRunId).toBe(started.runId);

    const status = await restarted.resumeRun(
      tenant.scope,
      started.runId,
      { status: 'approved', decidedBy: 'manager@example.com' },
      actor,
    );

    expect(status).toBe('succeeded');

    const closed = await records.getRecord(tenant.scope, workOrders.key, order.id);
    expect(closed.fields.status).toBe('Closed');

    // The node reran from its beginning on resume (LangGraph's documented behaviour), so
    // the ON CONFLICT upsert is what keeps this at one row rather than two.
    const rows = await tenant.client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM core.approvals WHERE workflow_run_id = $1`,
      [started.runId],
    );
    expect(rows.rows[0]?.count).toBe('1');
  }, 90_000);
});

describe('idempotency', () => {
  it('does not start a second run when the same event is redelivered', async () => {
    await publishTriageWorkflow('triage_retry');

    const order = await records.createRecord(
      tenant.scope,
      workOrders.key,
      { title: 'Belt worn', priority: 'Critical', status: 'Open' },
      context,
    );

    const trigger = {
      type: 'record.created' as const,
      collection: workOrders.key,
      record_id: order.id,
    };
    const key = 'outbox:99';

    const first = await runner.startRun({
      scope: tenant.scope,
      workflowKey: 'triage_retry',
      trigger,
      actor,
      idempotencyKey: key,
    });
    const second = await runner.startRun({
      scope: tenant.scope,
      workflowKey: 'triage_retry',
      trigger,
      actor,
      idempotencyKey: key,
    });

    expect(first.started).toBe(true);
    expect(second.started).toBe(false);
    expect(second.runId).toBe(first.runId);

    const rows = await tenant.client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM core.workflow_runs WHERE idempotency_key = $1`,
      [key],
    );
    expect(rows.rows[0]?.count).toBe('1');
  }, 90_000);
});

describe('wait for record change', () => {
  it('parks until the watched field matches, then resumes', async () => {
    const workflow = await createWorkflow(db(), tenant.scope.workspaceId, { key: 'inspection', name: 'Inspection' });
    const order = await records.createRecord(
      tenant.scope,
      workOrders.key,
      { title: 'Awaiting inspection', priority: 'Low', status: 'Open' },
      context,
    );

    const definition = WorkflowDefinitionSchema.parse({
      steps: [
        {
          id: 'await_close',
          type: 'wait.record',
          collection: workOrders.key,
          record_id: order.id,
          field: 'status',
          equals: 'Closed',
          next: 'note_it',
        },
        {
          id: 'note_it',
          type: 'record.update',
          collection: workOrders.key,
          record_id: order.id,
          values: { title: 'Inspection passed' },
        },
      ],
    });
    const version = await saveDraft(db(), workflow.id, definition, 'tester');
    await publishVersion(db(), workflow.id, version.version, tenant.scope);

    const started = await runner.startRun({
      scope: tenant.scope,
      workflowKey: 'inspection',
      trigger: { type: 'manual' },
      actor,
    });
    expect(started.status).toBe('waiting');

    // A change that does not satisfy the condition must leave it parked.
    await records.updateRecord(
      tenant.scope,
      workOrders.key,
      order.id,
      { priority: 'Critical' },
      context,
    );
    expect(
      await runner.evaluateWaits(
        tenant.scope,
        { collection: workOrders.key, recordId: order.id, fields: ['priority'] },
        actor,
      ),
    ).toBe(0);
    expect((await runner.getRun(tenant.scope, started.runId)).status).toBe('waiting');

    // The change it was waiting for.
    await records.updateRecord(
      tenant.scope,
      workOrders.key,
      order.id,
      { status: 'Closed' },
      context,
    );
    expect(
      await runner.evaluateWaits(
        tenant.scope,
        { collection: workOrders.key, recordId: order.id, fields: ['status'] },
        actor,
      ),
    ).toBe(1);

    expect((await runner.getRun(tenant.scope, started.runId)).status).toBe('succeeded');
    const finished = await records.getRecord(tenant.scope, workOrders.key, order.id);
    expect(finished.fields.title).toBe('Inspection passed');
  }, 90_000);
});
