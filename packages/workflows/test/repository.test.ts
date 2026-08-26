/**
 * Workflow definition storage and trigger matching, against real PostgreSQL.
 *
 * `findMatchingTriggers` joins `core.workflows`, which shares column names with
 * `core.workflow_triggers` — so an unqualified select list passes every single-table
 * test and then fails only on the joined query, at run time, inside the worker. That is
 * exactly what happened; these cover it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boundQueryable } from '@bmscore/records';
import type { Queryable } from '@bmscore/records';
import {
  createTrigger,
  createWorkflow,
  findMatchingTriggers,
  getPublishedDefinition,
  listTriggers,
  publishVersion,
  saveDraft,
} from '../src/repository.js';
import { WorkflowDefinitionSchema } from '../src/definition.js';
import { createTestTenant, type TestTenant } from './test-db.js';

let tenant: TestTenant;
let db: Queryable;

const definition = WorkflowDefinitionSchema.parse({
  steps: [{ id: 'only', type: 'approval.request', title: 'Decide' }],
});

beforeAll(async () => {
  tenant = await createTestTenant('repo');
  db = boundQueryable(tenant.connections, tenant.runtime);
}, 90_000);

afterAll(async () => {
  await tenant?.teardown();
});

async function publish(key: string): Promise<number> {
  const workflow = await createWorkflow(db, tenant.scope.workspaceId, { key, name: key });
  const version = await saveDraft(db, workflow.id, definition, 'tester');
  await publishVersion(db, workflow.id, version.version, tenant.scope);
  return workflow.id;
}

describe('trigger matching', () => {
  it('matches an enabled trigger on the right collection, across the join', async () => {
    const workflowId = await publish('on_created');
    await createTrigger(db, {
      workflowId,
      triggerType: 'record.created',
      config: { collection: 'work_orders' },
    });

    const matched = await findMatchingTriggers(db, tenant.scope.workspaceId, 'record.created', 'work_orders', ['title']);
    expect(matched.map((t) => t.workflowId)).toContain(workflowId);

    // Wrong collection, wrong event type: neither matches.
    expect(await findMatchingTriggers(db, tenant.scope.workspaceId, 'record.created', 'assets', [])).toHaveLength(0);
    expect(await findMatchingTriggers(db, tenant.scope.workspaceId, 'record.updated', 'work_orders', [])).toHaveLength(0);
  });

  it('narrows to triggers whose named fields actually changed', async () => {
    const workflowId = await publish('on_status');
    await createTrigger(db, {
      workflowId,
      triggerType: 'record.updated',
      config: { collection: 'jobs', fields: ['status'] },
    });

    const onStatus = await findMatchingTriggers(db, tenant.scope.workspaceId, 'record.updated', 'jobs', ['status']);
    expect(onStatus.map((t) => t.workflowId)).toContain(workflowId);

    // A change to an unrelated field must not wake it — this is what stops a "when
    // Status changes" automation firing on every edit.
    const onOther = await findMatchingTriggers(db, tenant.scope.workspaceId, 'record.updated', 'jobs', ['notes']);
    expect(onOther.map((t) => t.workflowId)).not.toContain(workflowId);
  });

  it('ignores unpublished and disabled workflows', async () => {
    const draft = await createWorkflow(db, tenant.scope.workspaceId, { key: 'never_published', name: 'Draft only' });
    await createTrigger(db, {
      workflowId: draft.id,
      triggerType: 'record.created',
      config: { collection: 'drafts' },
    });
    expect(await findMatchingTriggers(db, tenant.scope.workspaceId, 'record.created', 'drafts', [])).toHaveLength(0);

    const live = await publish('then_disabled');
    await createTrigger(db, {
      workflowId: live,
      triggerType: 'record.created',
      config: { collection: 'disabled' },
    });
    await db.query(`UPDATE core.workflows SET is_enabled = FALSE WHERE id = $1`, [live]);
    expect(await findMatchingTriggers(db, tenant.scope.workspaceId, 'record.created', 'disabled', [])).toHaveLength(0);
  });
});

describe('draft and publish', () => {
  it('keeps the published version stable while a new draft is written', async () => {
    const workflow = await createWorkflow(db, tenant.scope.workspaceId, { key: 'versioned', name: 'Versioned' });
    const first = await saveDraft(db, workflow.id, definition, 'tester');
    await publishVersion(db, workflow.id, first.version, tenant.scope);

    const changed = WorkflowDefinitionSchema.parse({
      steps: [{ id: 'only', type: 'approval.request', title: 'Changed' }],
    });
    const second = await saveDraft(db, workflow.id, changed, 'tester');
    expect(second.version).toBe(first.version + 1);

    // Still serving v1 — saving a draft must not change what runs.
    const published = await getPublishedDefinition(db, 'versioned', tenant.scope.workspaceId);
    expect(published.version).toBe(first.version);
    expect(JSON.stringify(published.definition)).toContain('Decide');

    await publishVersion(db, workflow.id, second.version, tenant.scope);
    expect(JSON.stringify((await getPublishedDefinition(db, 'versioned', tenant.scope.workspaceId)).definition)).toContain(
      'Changed',
    );
  });

  it('refuses to run a workflow that was never published', async () => {
    await createWorkflow(db, tenant.scope.workspaceId, { key: 'unpublished', name: 'Unpublished' });
    await expect(getPublishedDefinition(db, 'unpublished', tenant.scope.workspaceId)).rejects.toThrow(/not been published/);
  });
});

describe('trigger reads', () => {
  it('returns a created trigger from the single-table path too', async () => {
    const workflowId = await publish('listed');
    const created = await createTrigger(db, {
      workflowId,
      triggerType: 'schedule',
      config: { schedule_expression: 'rate(1 day)' },
    });

    const listed = await listTriggers(db, workflowId);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);
    expect(listed[0]?.config.schedule_expression).toBe('rate(1 day)');
  });
});

describe('trigger matching is confined to one workspace', () => {
  it('does not fire another workspace’s workflow on a same-keyed collection', async () => {
    // The scenario the workspace feature exists to prevent: Sales and Operations both
    // have `work_orders`, and a record created in one must not start the other's
    // automation. Before per-workspace keys this was the *same* key, so the trigger
    // config matched and the only thing standing between them was luck.
    const other = await tenant.client.query<{ id: string }>(
      `INSERT INTO core.workspaces (key, name) VALUES ('operations', 'Operations')
       RETURNING id::text AS id`,
    );
    const otherWorkspaceId = Number(other.rows[0]?.id);

    const theirs = await createWorkflow(db, otherWorkspaceId, {
      key: 'their_escalation',
      name: 'Their escalation',
    });
    const version = await saveDraft(db, theirs.id, trivialDefinition(), 'u1');
    await tenant.client.query(`UPDATE core.workflows SET current_version = $2 WHERE id = $1`, [
      theirs.id,
      version.version,
    ]);
    await createTrigger(db, {
      workflowId: theirs.id,
      triggerType: 'record.created',
      config: { collection: 'work_orders' },
    });

    // Asking as the *default* workspace never returns their workflow, even though the
    // trigger's collection key matches exactly. (It does return this workspace's own
    // `work_orders` triggers, created by the suites above — which is the point: same
    // key, different workspace, different answer.)
    const asDefault = await findMatchingTriggers(
      db,
      tenant.scope.workspaceId,
      'record.created',
      'work_orders',
      [],
    );
    expect(asDefault.map((t) => t.workflowId)).not.toContain(theirs.id);

    // Asking as the workspace that owns it finds exactly it.
    const asOther = await findMatchingTriggers(
      db,
      otherWorkspaceId,
      'record.created',
      'work_orders',
      [],
    );
    expect(asOther.map((t) => t.workflowId)).toEqual([theirs.id]);
  });
});

/** A one-step definition, enough to be publishable. */
function trivialDefinition() {
  return WorkflowDefinitionSchema.parse({
    steps: [
      {
        id: 'noop',
        type: 'condition',
        when: { left: { $ref: 'trigger.record_id' }, op: 'is_not_empty' },
        if_true: null,
        if_false: null,
      },
    ],
  });
}
