/**
 * The Phase 3 acceptance criterion, as an executable check.
 *
 * plan.md lines 2384-2401: a Maintenance Coordinator granted Work Orders read/update,
 * Assets read and Technicians read "can use those tools. It must fail when attempting
 * an ungranted collection/action."
 *
 * These drive the tools directly rather than through a model. That is deliberate — a
 * model is non-deterministic and might simply decline to call the tool you were trying
 * to test, so a green run would prove nothing. Calling the tool functions is exactly
 * what the model does when it decides to; skipping the model removes the coin toss,
 * not the coverage.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '@bmscore/shared';
import {
  CreateCollectionSchema,
  MetadataCache,
  RecordEngine,
  SchemaManager,
  boundQueryable,
  type Actor,
} from '@bmscore/records';
import { PermissionSet, type CollectionGrant } from '../src/permissions.js';
import { buildTools, summariseToolCall } from '../src/tool-registry.js';
import { createTestTenant, type TestTenant } from './test-db.js';

const actor: Actor = { type: 'user', id: 'user_test' };
const context = { actor, requestId: 'req_test' };

let tenant: TestTenant;
let tools: ReturnType<typeof buildTools>;

/** Invokes a tool the way the agent harness does, and parses its JSON reply. */
async function call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`No such tool: ${name}`);
  const result = (await tool.invoke(args)) as string;
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

beforeAll(async () => {
  tenant = await createTestTenant('tools');

  const metadata = new MetadataCache({ ttlMs: 1 });
  const schema = new SchemaManager({ connections: tenant.connections, metadata });
  const recordEngine = new RecordEngine({ connections: tenant.connections, metadata });

  const workOrders = await schema.createCollection(
    tenant.runtime,
    CreateCollectionSchema.parse({
      name: 'Work Orders',
      fields: [
        { name: 'Title', type: 'text' },
        { name: 'Status', type: 'single_select', options: { choices: ['Open', 'Done'] } },
        { name: 'Priority', type: 'single_select', options: { choices: ['Low', 'Critical'] } },
      ],
    }),
    context,
  );

  const assets = await schema.createCollection(
    tenant.runtime,
    CreateCollectionSchema.parse({
      name: 'Assets',
      fields: [{ name: 'Asset Name', type: 'text' }],
    }),
    context,
  );

  // The collection the agent is never granted. Everything about it must stay invisible.
  const payroll = await schema.createCollection(
    tenant.runtime,
    CreateCollectionSchema.parse({
      name: 'Payroll',
      fields: [
        { name: 'Employee', type: 'text' },
        { name: 'Salary', type: 'number' },
      ],
    }),
    context,
  );

  await recordEngine.createRecord(
    tenant.runtime,
    'work_orders',
    { title: 'Chiller leaking', status: 'Open', priority: 'Critical' },
    context,
  );
  await recordEngine.createRecord(
    tenant.runtime,
    'work_orders',
    { title: 'Replace tubes', status: 'Open', priority: 'Low' },
    context,
  );
  await recordEngine.createRecord(tenant.runtime, 'assets', { asset_name: 'Chiller A' }, context);
  await recordEngine.createRecord(
    tenant.runtime,
    'payroll',
    { employee: 'Thandi', salary: 642000 },
    context,
  );

  const grant = (
    overrides: Partial<CollectionGrant> & { collectionKey: string },
  ): CollectionGrant => ({
    collectionId: 0,
    canRead: false,
    canCreate: false,
    canUpdate: false,
    canDelete: false,
    ...overrides,
  });

  // Exactly the grants plan.md's acceptance scenario names.
  const permissions = new PermissionSet([
    grant({
      collectionId: workOrders.id,
      collectionKey: 'work_orders',
      canRead: true,
      canUpdate: true,
    }),
    grant({ collectionId: assets.id, collectionKey: 'assets', canRead: true }),
  ]);
  expect(payroll.id).toBeGreaterThan(0);

  tools = buildTools({
    runtime: tenant.runtime,
    permissions,
    recordEngine,
    metadata,
    db: boundQueryable(tenant.connections, tenant.runtime),
    actor: { type: 'agent', id: 'maintenance_coordinator' },
    requestId: 'req_test',
  });
});

afterAll(async () => {
  await tenant?.teardown();
});

describe('the granted tools work', () => {
  it('lists only the collections the agent may read', async () => {
    const listed = (await call('list_collections')) as { key: string }[];
    expect(listed.map((entry) => entry.key).sort()).toEqual(['assets', 'work_orders']);
  });

  it('describes a granted collection, including its field keys', async () => {
    const described = (await call('describe_collection', { collection: 'work_orders' })) as {
      fields: { key: string }[];
    };
    expect(described.fields.map((field) => field.key)).toContain('status');
  });

  it('finds records with a filter', async () => {
    const found = (await call('find_records', {
      collection: 'work_orders',
      filters: [{ field: 'priority', operator: 'eq', value: 'Critical' }],
    })) as { records: { fields: Record<string, unknown> }[] };

    expect(found.records).toHaveLength(1);
    expect(found.records[0]?.fields.title).toBe('Chiller leaking');
  });

  it('updates a record it was granted update on', async () => {
    const found = (await call('find_records', { collection: 'work_orders' })) as {
      records: { id: string }[];
    };
    const id = found.records[0]?.id;
    expect(id).toBeDefined();

    const updated = (await call('update_record', {
      collection: 'work_orders',
      record_id: id,
      values: { status: 'Done' },
    })) as { fields: Record<string, unknown> };

    expect(updated.fields.status).toBe('Done');
  });
});

describe('the ungranted ones fail', () => {
  /** The launch-blocking rule at plan.md line 2087. */
  it('refuses to read a collection it was never granted', async () => {
    await expect(call('find_records', { collection: 'payroll' })).rejects.toThrow(ForbiddenError);
    await expect(call('get_record', { collection: 'payroll', record_id: '1' })).rejects.toThrow(
      ForbiddenError,
    );
    await expect(call('describe_collection', { collection: 'payroll' })).rejects.toThrow(
      ForbiddenError,
    );
  });

  it('refuses an action it lacks on a collection it can read', async () => {
    // Work Orders is read/update — not create, and not delete.
    await expect(
      call('create_record', { collection: 'work_orders', values: { title: 'Nope' } }),
    ).rejects.toThrow(ForbiddenError);

    // Assets is read-only.
    await expect(
      call('update_record', { collection: 'assets', record_id: '1', values: { asset_name: 'X' } }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('does not ship a delete tool at all', () => {
    // plan.md §28 lists six record tools and no delete. An agent cannot destroy a
    // record in this MVP even if `can_delete` were granted.
    expect(tools.map((tool) => tool.name)).not.toContain('delete_record');
  });

  /**
   * The refusal must happen before any row is read, not after — otherwise a thrown
   * error would still have loaded the data into the process.
   */
  it('refuses without touching the data', async () => {
    await expect(call('find_records', { collection: 'payroll' })).rejects.toThrow(/payroll/);

    // And the ungranted collection's rows are still there, unread and unmodified.
    const rows = await tenant.client.query('SELECT count(*)::int AS n FROM data.collection_3');
    expect(rows.rows[0]?.n).toBe(1);
  });
});

/**
 * The workflow tools, and the second grant axis behind them (plan.md §28).
 *
 * `permissions.test.ts` proves `PermissionSet` refuses an ungranted workflow. What is
 * proven here is that the tool *asks* — an enforcement point nothing calls protects
 * nothing, which is the failure mode this whole axis exists to prevent: an agent granted
 * read on one collection starting a workflow that writes to another.
 */
describe('workflow tools', () => {
  /** Records what it was asked to start, and whether it was reached at all. */
  function stubEngine() {
    const started: string[] = [];
    const runs = new Map<number, { workflowKey: string }>([
      [1, { workflowKey: 'escalate_fault' }],
      [2, { workflowKey: 'close_month' }],
    ]);

    return {
      started,
      engine: {
        startRun: ({ workflowKey }: { workflowKey: string }) => {
          started.push(workflowKey);
          return Promise.resolve({ runId: 1, status: 'running', started: true });
        },
        getRun: (_runtime: unknown, runId: number) => {
          const run = runs.get(runId);
          if (!run) throw new Error(`no run ${String(runId)}`);
          return Promise.resolve({
            id: runId,
            workflowKey: run.workflowKey,
            status: 'succeeded',
            error: null,
            startedAt: null,
            finishedAt: null,
          });
        },
      },
    };
  }

  function workflowTools(canStart: boolean) {
    const { started, engine } = stubEngine();
    const permissions = new PermissionSet(
      [{ collectionId: 1, collectionKey: 'work_orders', canRead: true } as CollectionGrant],
      [{ workflowId: 1, workflowKey: 'escalate_fault', canStart }],
    );

    const built = buildTools({
      runtime: tenant.runtime,
      permissions,
      recordEngine: new RecordEngine({
        connections: tenant.connections,
        metadata: new MetadataCache({ ttlMs: 1 }),
      }),
      metadata: new MetadataCache({ ttlMs: 1 }),
      db: boundQueryable(tenant.connections, tenant.runtime),
      actor: { type: 'agent', id: 'maintenance_coordinator' },
      requestId: 'req_wf',
      workflows: engine as never,
    });

    const invoke = async (name: string, args: Record<string, unknown>) => {
      const found = built.find((candidate) => candidate.name === name);
      if (!found) throw new Error(`No such tool: ${name}`);
      return (await found.invoke(args)) as string;
    };

    return { started, invoke, names: built.map((t) => t.name) };
  }

  it('offers the workflow tools only when an engine is wired in', () => {
    // The suite's main context has no workflow engine, so it must show six tools, not
    // nine — a tool that fails when the model reaches for it is worse than its absence.
    expect(tools.map((tool) => tool.name)).not.toContain('start_workflow');
    expect(workflowTools(true).names).toContain('start_workflow');
  });

  it('starts a workflow it was granted', async () => {
    const { started, invoke } = workflowTools(true);

    const result = JSON.parse(await invoke('start_workflow', { workflow_key: 'escalate_fault' }));

    expect(result).toMatchObject({ workflow_run_id: 1, started: true });
    expect(started).toEqual(['escalate_fault']);
  });

  it('refuses a workflow it was not granted, without starting anything', async () => {
    const { started, invoke } = workflowTools(false);

    await expect(invoke('start_workflow', { workflow_key: 'escalate_fault' })).rejects.toThrow(
      ForbiddenError,
    );
    // The escalation guard is only real if it fires *before* the engine is reached.
    expect(started).toEqual([]);
  });

  it('refuses a workflow that was never granted at all', async () => {
    const { started, invoke } = workflowTools(true);

    await expect(invoke('start_workflow', { workflow_key: 'close_month' })).rejects.toThrow(
      ForbiddenError,
    );
    expect(started).toEqual([]);
  });

  it('gates reading a run by the same grant as starting one', async () => {
    const { invoke } = workflowTools(true);

    // Run 1 belongs to the granted workflow; run 2 does not. A run's status and output
    // describe a workflow, so an agent with no claim on the workflow has none on the run.
    await expect(invoke('get_workflow_run', { workflow_run_id: 1 })).resolves.toContain(
      'escalate_fault',
    );
    await expect(invoke('get_workflow_run', { workflow_run_id: 2 })).rejects.toThrow(
      ForbiddenError,
    );
  });
});

describe('activity summaries', () => {
  it('renders a human-readable line, never raw arguments', () => {
    expect(summariseToolCall('find_records', { collection: 'work_orders' })).toBe(
      'Searching work_orders',
    );
    expect(summariseToolCall('update_record', { collection: 'work_orders' })).toBe(
      'Updating a work_orders record',
    );
  });

  it('degrades gracefully for a tool it does not know', () => {
    expect(summariseToolCall('some_new_tool', {})).toBe('some new tool');
  });
});
