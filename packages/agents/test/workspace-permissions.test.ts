/**
 * Agent grants composed with workspace shares, against a real database.
 *
 * `@bmscore/workspaces` proves `ReachableSet.intersect` in the abstract. This proves the
 * intersection is actually reached from `loadPermissions` — the one place it happens, and
 * the one place that decides what every agent tool may touch.
 *
 * The rule under test: **an agent grant and a workspace share are AND-ed, never OR-ed.**
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { grantShare, resolveSystemScope, type WorkspaceScope } from '@bmscore/workspaces';
import { MetadataCache, SchemaManager, CreateCollectionSchema, boundQueryable } from '@bmscore/records';
import { loadPermissions } from '../src/permissions.js';
import { AgentService } from '../src/agent-service.js';
import { ModelFactory } from '../src/model-factory.js';
import { createTestTenant, type TestTenant } from './test-db.js';

let tenant: TestTenant;
let ops: WorkspaceScope;
let agents: AgentService;
let schema: SchemaManager;

const context = { actor: { type: 'user' as const, id: 'u1' }, requestId: 'r1' };
const auditContext = { actorId: 'u1', requestId: 'r1' };

/** The Sales agent's id, and the Operations collection shared into Sales. */
let agentId: number;
let sharedCollectionId: number;

beforeAll(async () => {
  tenant = await createTestTenant('wsperm');

  const metadata = new MetadataCache({ ttlMs: 1 });
  schema = new SchemaManager({ connections: tenant.connections, metadata });
  agents = new AgentService({
    connections: tenant.connections,
    metadata,
    models: ModelFactory.fromEnv(),
  });

  const created = await tenant.client.query<{ id: string }>(
    `INSERT INTO core.workspaces (key, name) VALUES ('operations', 'Operations') RETURNING id::text AS id`,
  );
  ops = await resolveSystemScope(tenant.client, tenant.runtime, Number(created.rows[0]?.id));

  // Operations owns the collection; the default workspace will be granted read on it.
  const workOrders = await schema.createCollection(
    ops,
    CreateCollectionSchema.parse({ name: 'Work Orders', fields: [{ name: 'Title', type: 'text' }] }),
    context,
  );
  sharedCollectionId = workOrders.id;

  await grantShare(
    tenant.client,
    {
      collectionId: workOrders.id,
      granteeWorkspaceId: tenant.scope.workspaceId,
      canRead: true,
    },
    auditContext,
  );

  // An agent in the default workspace, granted *everything* on that shared collection.
  const scope = await resolveSystemScope(tenant.client, tenant.runtime, tenant.scope.workspaceId);
  const agent = await agents.createAgent(
    scope,
    { name: 'Coordinator', instructions: 'Help.', model: 'claude-sonnet-4-5' },
    context,
  );
  agentId = Number(
    (
      await tenant.client.query<{ id: string }>(
        `SELECT id::text AS id FROM core.agents WHERE key = $1 AND workspace_id = $2`,
        [agent.key, scope.workspaceId],
      )
    ).rows[0]?.id,
  );

  await tenant.client.query(
    `INSERT INTO core.agent_collection_permissions
       (agent_id, collection_id, can_read, can_create, can_update, can_delete)
     VALUES ($1, $2, TRUE, TRUE, TRUE, TRUE)`,
    [agentId, workOrders.id],
  );
}, 120_000);

afterAll(async () => {
  await tenant?.teardown();
}, 60_000);

/** A scope for the default workspace, freshly resolved so it sees current shares. */
async function salesScope(): Promise<WorkspaceScope> {
  return resolveSystemScope(tenant.client, tenant.runtime, tenant.scope.workspaceId);
}

describe('agent grants intersected with a workspace share', () => {
  it('clamps a full grant down to what the share allows', async () => {
    const scope = await salesScope();
    const permissions = await loadPermissions(
      boundQueryable(tenant.connections, tenant.runtime),
      scope,
      agentId,
    );

    const grant = permissions.grants().find((g) => g.collectionId === sharedCollectionId);

    // Stored as read+create+update+delete. Shared read-only. Effective: read.
    expect(grant).toMatchObject({
      canRead: true,
      canCreate: false,
      canUpdate: false,
      canDelete: false,
    });

    expect(permissions.can(grant!.collectionKey, 'read')).toBe(true);
    expect(permissions.can(grant!.collectionKey, 'update')).toBe(false);
    expect(() => {
      permissions.assertCan(grant!.collectionKey, 'update');
    }).toThrow();
  });

  it('drops the collection entirely once the share is revoked', async () => {
    await tenant.client.query(`DELETE FROM core.resource_shares WHERE collection_id = $1`, [
      sharedCollectionId,
    ]);

    const scope = await salesScope();
    const permissions = await loadPermissions(
      boundQueryable(tenant.connections, tenant.runtime),
      scope,
      agentId,
    );

    // Dropped, not zeroed: the key must not appear in `readableCollections()`, or the
    // system prompt and `list_collections` would advertise a collection the agent cannot
    // touch — an enumeration oracle for the tenant's other workspaces.
    expect(permissions.grants()).toHaveLength(0);
    expect(permissions.readableCollections()).toHaveLength(0);
  });

  it('takes effect on the next run without anyone rewriting the agent grant', async () => {
    // The stored grant is untouched — revocation bit purely through the intersection.
    const stored = await tenant.client.query<{ can_update: boolean }>(
      `SELECT can_update FROM core.agent_collection_permissions WHERE agent_id = $1`,
      [agentId],
    );
    expect(stored.rows[0]?.can_update).toBe(true);
  });
});

describe('setPermissions', () => {
  it('refuses a grant naming a collection the workspace cannot reach', async () => {
    // Nothing is shared any more, so the Operations collection is out of reach and an
    // admin gets an error rather than a grant that silently never applies.
    const scope = await salesScope();
    const opsCollection = await schema.getCollection(ops, 'work_orders');

    await expect(
      agents.setPermissions(
        scope,
        'coordinator',
        { grants: [{ collection: opsCollection.key, read: true }] },
        context,
      ),
    ).rejects.toThrow(/No such collection/);
  });
});
