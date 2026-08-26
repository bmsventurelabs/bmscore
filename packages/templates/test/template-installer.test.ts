/**
 * Phase 5's acceptance criterion (plan.md lines 2534-2547) as an executable check.
 *
 * > New organisation selects Maintenance. Without deployment it receives: collections,
 * > fields, views, agent, workflow. Everything can then be edited.
 *
 * Driven against real PostgreSQL through the real services, for the reason Appendix C8
 * gives about the tool-registry suite: what is being claimed here is that a template
 * produces *actual database objects* a tenant can then use, and only real DDL can
 * demonstrate that.
 *
 * The agent step is stubbed (a live model may decline to act, which would make a green
 * run meaningless — Appendix C8 again, and D3.2's still-open Bedrock gates). Everything
 * either side of the model call is real.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveSystemScope } from '@bmscore/workspaces';
import { MetadataCache, RecordEngine, SchemaManager, boundQueryable } from '@bmscore/records';
import type { Actor, Queryable } from '@bmscore/records';
import { AgentService, ModelFactory } from '@bmscore/agents';
import { ApprovalService, WorkflowRunner, listTriggers, listWorkflows } from '@bmscore/workflows';
import type { AgentRunner } from '@bmscore/workflows';
import { TEMPLATE_KEYS, TemplateInstaller, listTemplates } from '../src/index.js';
import { createTestTenant, tableExists, type TestTenant } from './test-db.js';

const actor: Actor = { type: 'system', id: 'template_installer_test' };
const context = { actor, requestId: 'req_tpl' };

/** Returns a fixed triage answer, so the graph runs without reaching Bedrock. */
const agents: AgentRunner = {
  run() {
    return Promise.resolve({
      text: 'Critical',
      usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
      runId: 0,
    });
  },
};

let tenant: TestTenant;
let installer: TemplateInstaller;
let schema: SchemaManager;
let agentService: AgentService;
let records: RecordEngine;

function db(): Queryable {
  return boundQueryable(tenant.connections, tenant.runtime);
}

async function countOf(sql: string): Promise<number> {
  const result = await tenant.client.query<{ count: string }>(sql);
  return Number(result.rows[0]?.count ?? '0');
}

beforeAll(async () => {
  tenant = await createTestTenant('installer');
  const metadata = new MetadataCache({ ttlMs: 1 });
  const models = ModelFactory.fromEnv();

  schema = new SchemaManager({ connections: tenant.connections, metadata });
  agentService = new AgentService({ connections: tenant.connections, metadata, models });
  records = new RecordEngine({ connections: tenant.connections, metadata });
  installer = new TemplateInstaller({ connections: tenant.connections, metadata, models });
}, 120_000);

afterAll(async () => {
  await tenant?.teardown();
});

describe('catalog', () => {
  it('lists every template, and each one is installable by key', () => {
    const catalog = listTemplates();
    expect(catalog.map((entry) => entry.key)).toEqual([...TEMPLATE_KEYS]);

    for (const entry of catalog) {
      expect(entry.name.length).toBeGreaterThan(0);
      expect(entry.collectionNames.length).toBeGreaterThan(0);
      expect(entry.agentName.length).toBeGreaterThan(0);
    }
  });
});

describe('installing the Maintenance template', () => {
  it('creates real collections, fields and views', async () => {
    const result = await installer.install(tenant.scope, 'maintenance', context);

    expect(result.collections.map((c) => c.name)).toEqual([
      'Technicians',
      'Contractors',
      'Parts',
      'Assets',
      'Evidence',
      'Work Orders',
    ]);
    expect(result.collections.every((c) => c.created)).toBe(true);

    // Physical tables, not metadata rows claiming they exist.
    const workOrders = await schema.getCollection(tenant.scope, 'work_orders');
    expect(await tableExists(tenant.client, 'data', workOrders.physicalTable)).toBe(true);

    // The relationship to Assets is a junction table, per Appendix B2.1.
    const assetField = workOrders.fields.find((field) => field.name === 'Asset');
    expect(assetField?.fieldType).toBe('relationship');
    expect(await tableExists(tenant.client, 'data', assetField!.physicalColumn)).toBe(true);

    // A typed column, not a JSONB blob (plan.md line 606-612).
    const columns = await tenant.client.query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns
        WHERE table_schema = 'data' AND table_name = $1 AND column_name = $2`,
      [workOrders.physicalTable, workOrders.fields.find((f) => f.name === 'Title')!.physicalColumn],
    );
    expect(columns.rows[0]?.data_type).toBe('text');

    // One default view per collection — the `core.views` writer added for this phase.
    expect(await countOf(`SELECT count(*)::text AS count FROM core.views`)).toBe(6);
  }, 120_000);

  it('creates a published agent holding both kinds of grant', async () => {
    const agent = await agentService.getAgent(tenant.scope, 'maintenance_coordinator');

    expect(agent.name).toBe('Maintenance Coordinator');
    expect(agent.status).toBe('published');
    expect(agent.published).not.toBeNull();

    const granted = agent.permissions.filter((p) => p.canRead).map((p) => p.collectionKey).sort();
    expect(granted).toEqual(['assets', 'technicians', 'work_orders']);

    // Only Work Orders is writable — a template does not hand an agent more than it needs.
    const writable = agent.permissions.filter((p) => p.canUpdate).map((p) => p.collectionKey);
    expect(writable).toEqual(['work_orders']);

    // The second grant axis, which had no writer before this phase (Appendix D4.1).
    const workflowGrants = await tenant.client.query<{ can_start: boolean; key: string }>(
      `SELECT p.can_start, w.key
         FROM core.agent_workflow_permissions p
         JOIN core.workflows w ON w.id = p.workflow_id`,
    );
    expect(workflowGrants.rows).toEqual([{ can_start: true, key: 'work_order_triage' }]);
  }, 120_000);

  it('creates a published workflow triggered by new work orders', async () => {
    const workflows = await listWorkflows(db(), tenant.scope.workspaceId);
    expect(workflows).toHaveLength(1);

    const workflow = workflows[0]!;
    expect(workflow.key).toBe('work_order_triage');
    expect(workflow.currentVersion).toBe(1);

    const triggers = await listTriggers(db(), workflow.id);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.triggerType).toBe('record.created');
    expect(triggers[0]?.config.collection).toBe('work_orders');
    expect(triggers[0]?.isEnabled).toBe(true);
  }, 120_000);
});

/**
 * The half of the acceptance criterion that is easy to skip and is the whole point:
 * "Everything can then be edited." An installed object must be indistinguishable from
 * a hand-made one, which is only true because installation went through these same
 * public services rather than around them.
 */
describe('everything can then be edited', () => {
  it('accepts a new field on an installed, populated collection', async () => {
    await records.createRecord(
      tenant.scope,
      'work_orders',
      { title: 'Seed row', status: 'Open' },
      context,
    );

    const added = await schema.addField(
      tenant.scope,
      'work_orders',
      { name: 'Cost Centre', type: 'text', required: false, unique: false, options: {} },
      context,
    );

    expect(added.key).toBe('cost_centre');
    const workOrders = await schema.getCollection(tenant.scope, 'work_orders');
    expect(workOrders.fields.some((field) => field.key === 'cost_centre')).toBe(true);
  }, 120_000);

  it('accepts an edit to the installed agent as an ordinary draft', async () => {
    const updated = await agentService.updateAgent(
      tenant.scope,
      'maintenance_coordinator',
      { instructions: 'Tenant-edited instructions.' },
      context,
    );

    // Editing writes a draft and leaves the published version running (Appendix C5.2).
    expect(updated.draft?.instructions).toBe('Tenant-edited instructions.');
    expect(updated.published?.instructions).not.toBe('Tenant-edited instructions.');
  }, 120_000);

  it('runs the installed workflow end to end when a work order is created', async () => {
    const runner = new WorkflowRunner({
      connections: tenant.connections,
      recordEngine: records,
      agents,
    });
    const approvals = new ApprovalService();

    const order = await records.createRecord(
      tenant.scope,
      'work_orders',
      { title: 'Compressor down', priority: 'Critical', status: 'Open' },
      context,
    );

    const started = await runner.startRun({
      scope: tenant.scope,
      workflowKey: 'work_order_triage',
      trigger: { type: 'record.created', collection: 'work_orders', record_id: order.id },
      actor,
      idempotencyKey: `outbox:${order.id}`,
    });

    // The stub answers "Critical", so the template's condition routes to approval.
    expect(started.started).toBe(true);
    expect(started.status).toBe('waiting');

    const pending = await approvals.list(db(), tenant.scope.workspaceId, { status: 'pending' });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.stepId).toBe('ask_manager');

    await approvals.decide(db(), tenant.scope.workspaceId, pending[0]!.id, {
      status: 'approved',
      decidedBy: 'manager@example.com',
    });

    const status = await runner.resumeRun(
      tenant.scope,
      started.runId,
      { status: 'approved', decidedBy: 'manager@example.com' },
      actor,
    );

    expect(status).toBe('succeeded');

    // The template's own record.update step ran against the template's own collection.
    const closed = await records.getRecord(tenant.scope, 'work_orders', order.id);
    expect(closed.fields.status).toBe('Closed');
  }, 120_000);
});

/**
 * The property the caller's retry policy rests on. `createCollection` allocates a fresh
 * key from `uniqueKey(slugify(name), taken)` rather than upserting, so without the
 * installer's check-then-create this would produce `work_orders_2` and a second agent.
 */
describe('idempotency', () => {
  it('converges rather than duplicating when installed a second time', async () => {
    const before = {
      collections: await countOf(`SELECT count(*)::text AS count FROM core.collections`),
      fields: await countOf(`SELECT count(*)::text AS count FROM core.fields`),
      views: await countOf(`SELECT count(*)::text AS count FROM core.views`),
      agents: await countOf(`SELECT count(*)::text AS count FROM core.agents`),
      workflows: await countOf(`SELECT count(*)::text AS count FROM core.workflows`),
      triggers: await countOf(`SELECT count(*)::text AS count FROM core.workflow_triggers`),
      versions: await countOf(`SELECT count(*)::text AS count FROM core.workflow_versions`),
    };

    const result = await installer.install(tenant.scope, 'maintenance', context);

    expect(result.collections.every((collection) => collection.created)).toBe(false);
    expect(result.agentCreated).toBe(false);
    expect(result.workflowCreated).toBe(false);
    expect(result.workflowPublished).toBe(false);

    expect({
      collections: await countOf(`SELECT count(*)::text AS count FROM core.collections`),
      fields: await countOf(`SELECT count(*)::text AS count FROM core.fields`),
      views: await countOf(`SELECT count(*)::text AS count FROM core.views`),
      agents: await countOf(`SELECT count(*)::text AS count FROM core.agents`),
      workflows: await countOf(`SELECT count(*)::text AS count FROM core.workflows`),
      triggers: await countOf(`SELECT count(*)::text AS count FROM core.workflow_triggers`),
      versions: await countOf(`SELECT count(*)::text AS count FROM core.workflow_versions`),
    }).toEqual(before);

    // Specifically: no `work_orders_2`.
    const keys = await schema.listCollections(tenant.scope);
    expect(keys.filter((collection) => collection.key.startsWith('work_orders'))).toHaveLength(1);
  }, 120_000);

  it('leaves a tenant-added field alone on re-install', async () => {
    const workOrders = await schema.getCollection(tenant.scope, 'work_orders');
    expect(workOrders.fields.some((field) => field.key === 'cost_centre')).toBe(true);
  });
});

/** Construction and Dispatch install into their own tenants, cleanly, from scratch. */
describe.each(['construction', 'dispatch'] as const)('installing %s', (key) => {
  it('creates its collections, agent and published workflow', async () => {
    const other = await createTestTenant(key);
    try {
      const metadata = new MetadataCache({ ttlMs: 1 });
      const models = ModelFactory.fromEnv();
      const scoped = new TemplateInstaller({
        connections: other.connections,
        metadata,
        models,
      });

      const result = await scoped.install(other.scope, key, context);
      expect(result.collections.every((collection) => collection.created)).toBe(true);
      expect(result.agentCreated).toBe(true);
      expect(result.workflowPublished).toBe(true);

      const workflows = await listWorkflows(boundQueryable(other.connections, other.runtime), other.scope.workspaceId);
      expect(workflows[0]?.currentVersion).toBe(1);

      const agentService2 = new AgentService({
        connections: other.connections,
        metadata,
        models,
      });
      const installed = await agentService2.listAgents(other.scope);
      expect(installed[0]?.status).toBe('published');
    } finally {
      await other.teardown();
    }
  }, 120_000);
});

describe('the same template in two workspaces', () => {
  it('installs into each independently, with its own collections', async () => {
    // The reason `template_installations` gained a composite sort key. Keyed on the
    // template alone, the second workspace's install collided with the first's row and
    // was refused as "already installed" — an install it had never performed, into a
    // workspace with none of the collections.
    const second = await tenant.client.query<{ id: string }>(
      `INSERT INTO core.workspaces (key, name) VALUES ('operations', 'Operations')
       RETURNING id::text AS id`,
    );
    const opsScope = await resolveSystemScope(
      tenant.client,
      tenant.runtime,
      Number(second.rows[0]?.id),
    );

    const result = await installer.install(opsScope, 'maintenance', context);
    expect(result.collections.every((collection) => collection.created)).toBe(true);

    // Same keys in both workspaces — not `work_orders_2`.
    const inDefault = await new SchemaManager({
      connections: tenant.connections,
      metadata: new MetadataCache({ ttlMs: 1 }),
    }).listCollections(tenant.scope);
    const inOps = await new SchemaManager({
      connections: tenant.connections,
      metadata: new MetadataCache({ ttlMs: 1 }),
    }).listCollections(opsScope);

    expect(inOps.map((c) => c.key).sort()).toEqual(inDefault.map((c) => c.key).sort());

    // Different collections, though: no id appears in both.
    const overlap = inOps.filter((o) => inDefault.some((d) => d.id === o.id));
    expect(overlap).toEqual([]);

    // And each workspace's agent is its own.
    const agents = await tenant.client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM core.agents WHERE key = 'maintenance_coordinator'`,
    );
    expect(agents.rows[0]?.count).toBe('2');
  }, 180_000);
});
