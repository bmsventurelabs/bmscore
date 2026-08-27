/**
 * The workspace boundary, as records actually enforces it.
 *
 * Everything here is a property of the metadata filter plus the DDL guards, against a
 * real database. The unit tests in `@bmscore/workspaces` prove the AND rule in the
 * abstract; this proves the rule is actually reached from a record operation.
 *
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { grantShare, resolveSystemScope, type WorkspaceScope } from '@bmscore/workspaces';
import { MetadataCache } from '../src/metadata.js';
import { RecordEngine } from '../src/record-engine.js';
import { SchemaManager } from '../src/schema-manager.js';
import { CollectionNotFoundError, RelationshipTargetNotFoundError } from '../src/errors.js';
import { CreateCollectionSchema, ListQuerySchema, NewFieldSchema } from '../src/types.js';
import { boundQueryable } from '../src/transaction.js';
import { createTestTenant, type TestTenant } from './test-db.js';

let tenant: TestTenant;
let schema: SchemaManager;
let records: RecordEngine;
let metadata: MetadataCache;

/** A second workspace, standing in for another department. */
let ops: WorkspaceScope;

const context = { actor: { type: 'user' as const, id: 'u1' }, requestId: 'r1' };
const auditContext = { actorId: 'u1', requestId: 'r1' };

beforeAll(async () => {
  tenant = await createTestTenant('wsscope');

  // A short TTL keeps each assertion reading what the previous one wrote.
  metadata = new MetadataCache({ ttlMs: 1 });
  schema = new SchemaManager({ connections: tenant.connections, metadata });
  records = new RecordEngine({ connections: tenant.connections, metadata });

  const created = await tenant.client.query<{ id: string }>(
    `INSERT INTO core.workspaces (key, name) VALUES ('operations', 'Operations') RETURNING id::text AS id`,
  );
  ops = await resolveSystemScope(tenant.client, tenant.runtime, Number(created.rows[0]?.id));
}, 120_000);

afterAll(async () => {
  await tenant?.teardown();
}, 60_000);

/** Rebuilds `ops` so it picks up shares granted since it was last resolved. */
async function reresolveOps(): Promise<WorkspaceScope> {
  return resolveSystemScope(tenant.client, tenant.runtime, ops.workspaceId);
}

describe('a collection belongs to exactly one workspace', () => {
  it('is invisible from another workspace, as "not found" rather than "forbidden"', async () => {
    await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Invoices', fields: [{ name: 'Reference', type: 'text' }] }),
      context,
    );

    // Visible where it was created.
    await expect(schema.getCollection(tenant.scope, 'invoices')).resolves.toMatchObject({
      key: 'invoices',
      workspaceId: tenant.scope.workspaceId,
    });

    // Not from the other workspace. `CollectionNotFoundError`, deliberately — telling a
    // caller "this exists but is not yours" is how you let them enumerate a tenant.
    await expect(schema.getCollection(ops, 'invoices')).rejects.toBeInstanceOf(
      CollectionNotFoundError,
    );

    // And it does not appear in the listing either.
    const listed = await schema.listCollections(ops);
    expect(listed.map((collection) => collection.key)).not.toContain('invoices');
  });

  it('refuses record reads and writes from another workspace', async () => {
    await expect(records.listRecords(ops, 'invoices', ListQuerySchema.parse({}))).rejects.toBeInstanceOf(
      CollectionNotFoundError,
    );
    await expect(
      records.createRecord(ops, 'invoices', { reference: 'INV-1' }, context),
    ).rejects.toBeInstanceOf(CollectionNotFoundError);
  });
});

describe('a share opens a collection up to the ceiling it grants', () => {
  it('makes it readable, and readable only', async () => {
    const invoices = await schema.getCollection(tenant.scope, 'invoices');
    await records.createRecord(tenant.scope, 'invoices', { reference: 'INV-1' }, context);

    await grantShare(
      tenant.client,
      { collectionId: invoices.id, granteeWorkspaceId: ops.workspaceId, canRead: true },
      auditContext,
    );

    const scoped = await reresolveOps();

    // Reading through the share works, and returns the owner's rows.
    const page = await records.listRecords(scoped, 'invoices', ListQuerySchema.parse({}));
    expect(page.records).toHaveLength(1);
    expect(page.records[0]?.fields.reference).toBe('INV-1');

    // The ceiling is read-only, and `ReachableSet` is where that is decided.
    const ceiling = scoped.reachable.ceilingFor(invoices);
    expect(ceiling).toMatchObject({ canRead: true, canUpdate: false, canCreate: false });
  });

  it('does not let the grantee change the collection itself', async () => {
    // Sharing grants access to *records*. The shape of the collection stays the owning
    // workspace's business, so DDL is loaded own-workspace-only and this is a 404.
    const scoped = await reresolveOps();

    await expect(
      schema.addField(scoped, 'invoices', NewFieldSchema.parse({ name: 'Sneaky', type: 'text' }), context),
    ).rejects.toBeInstanceOf(CollectionNotFoundError);

    await expect(schema.deleteCollection(scoped, 'invoices', context)).rejects.toBeInstanceOf(
      CollectionNotFoundError,
    );
  });

  it('stops applying as soon as it is revoked', async () => {
    const invoices = await schema.getCollection(tenant.scope, 'invoices');
    await tenant.client.query(`DELETE FROM core.resource_shares WHERE collection_id = $1`, [
      invoices.id,
    ]);

    const scoped = await reresolveOps();
    await expect(records.listRecords(scoped, 'invoices', ListQuerySchema.parse({}))).rejects.toBeInstanceOf(
      CollectionNotFoundError,
    );
  });
});

describe('relationships cannot cross a workspace boundary', () => {
  it('refuses a relationship field pointing at another workspace’s collection', async () => {
    await schema.createCollection(ops, CreateCollectionSchema.parse({ name: 'Suppliers' }), context);

    // `invoices` lives in the default workspace; `ops` may not link to it — not even
    // when it is shared, because a junction table's foreign keys outlive a revocable
    // grant.
    await expect(
      schema.addField(
        ops,
        'suppliers',
        NewFieldSchema.parse({
          name: 'Invoice',
          type: 'relationship',
          relatedCollection: 'invoices',
        }),
        context,
      ),
    ).rejects.toBeInstanceOf(RelationshipTargetNotFoundError);
  });

  it('still allows one within the same workspace', async () => {
    await schema.createCollection(ops, CreateCollectionSchema.parse({ name: 'Deliveries' }), context);

    const field = await schema.addField(
      ops,
      'deliveries',
      NewFieldSchema.parse({
        name: 'Supplier',
        type: 'relationship',
        relatedCollection: 'suppliers',
      }),
      context,
    );

    expect(field.fieldType).toBe('relationship');
    expect(field.relatedCollectionId).toBeGreaterThan(0);
  });
});

describe('two workspaces may hold the same key', () => {
  it('creates both without suffixing, and resolves each to its own', async () => {
    // The point of per-workspace keys, and only legal since `0007` re-keyed the
    // constraint. Before it, the second create would have become `customers_2`.
    const mine = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Customers' }),
      context,
    );
    const theirs = await schema.createCollection(
      ops,
      CreateCollectionSchema.parse({ name: 'Customers' }),
      context,
    );

    expect(mine.key).toBe('customers');
    expect(theirs.key).toBe('customers');
    expect(mine.id).not.toBe(theirs.id);

    // Same key, different collection, depending on who is asking.
    await expect(schema.getCollection(tenant.scope, 'customers')).resolves.toMatchObject({
      id: mine.id,
    });
    await expect(schema.getCollection(ops, 'customers')).resolves.toMatchObject({ id: theirs.id });

    // Physical tables stay tenant-unique, which is what makes any of this safe.
    expect(mine.physicalTable).not.toBe(theirs.physicalTable);
  });

  it('lists one collection per key, so the listing matches what `get` resolves', async () => {
    // Caught by smoke-testing the real API: the default workspace owns `customers` and
    // also has Operations' `customers` shared in, and the listing showed both. Two rows
    // with the same key is a collection nobody can open — every route and every agent
    // tool addresses a collection by key.
    const listed = await schema.listCollections(tenant.scope);
    const keys = listed.map((collection) => collection.key);
    expect(new Set(keys).size).toBe(keys.length);

    // The one that survives is the one `get` returns.
    const resolved = await schema.getCollection(tenant.scope, 'customers');
    expect(listed.find((c) => c.key === 'customers')?.id).toBe(resolved.id);
  });

  it('lets your own collection win over one shared in under the same key', async () => {
    const theirs = await schema.getCollection(ops, 'customers');
    await grantShare(
      tenant.client,
      {
        collectionId: theirs.id,
        granteeWorkspaceId: tenant.scope.workspaceId,
        canRead: true,
      },
      auditContext,
    );

    // `customers` now matches two reachable collections for the default workspace. Your
    // own always wins — otherwise granting a share would silently redirect an existing
    // collection to somebody else's data, a change nobody on this side made or can see.
    const mine = await schema.getCollection(tenant.scope, 'customers');
    expect(mine.workspaceId).toBe(tenant.scope.workspaceId);
    expect(mine.id).not.toBe(theirs.id);
  });
});

describe('the metadata cache serves one tenant to many workspaces', () => {
  it('gives each scope its own view of the same cached load', async () => {
    // One cached array, two filtered views — this is the WeakMap memo doing its job.
    const shared = new MetadataCache({ ttlMs: 30_000 });
    const db = boundQueryable(tenant.connections, tenant.runtime);

    const defaultView = await shared.list(tenant.scope, db);
    const opsView = await shared.list(await reresolveOps(), db);

    expect(defaultView.map((c) => c.key)).toContain('invoices');
    expect(opsView.map((c) => c.key)).not.toContain('invoices');
    expect(opsView.map((c) => c.key)).toEqual(
      expect.arrayContaining(['suppliers', 'deliveries']),
    );
  });
});

describe('the audit trail attributes actions to a workspace', () => {
  it('records the workspace for schema and record changes in each', async () => {
    // The question workspaces create is "what happened in Sales?", and audit is where
    // it gets answered. A `workspace_id` that some writers set and others forget answers
    // it for some rows and not others — and the gaps are invisible, which is worse than
    // not having the column.
    await tenant.client.query(`DELETE FROM core.audit_events`);

    await schema.createCollection(
      ops,
      CreateCollectionSchema.parse({ name: 'Audited', fields: [{ name: 'Note', type: 'text' }] }),
      context,
    );
    await records.createRecord(ops, 'audited', { note: 'hello' }, context);

    const rows = await tenant.client.query<{ action: string; workspace_id: string | null }>(
      `SELECT action, workspace_id::text AS workspace_id FROM core.audit_events ORDER BY id`,
    );

    expect(rows.rows.length).toBeGreaterThan(0);
    expect(rows.rows.every((row) => row.workspace_id !== null)).toBe(true);
    expect(new Set(rows.rows.map((row) => row.workspace_id))).toEqual(
      new Set([String(ops.workspaceId)]),
    );
  });
});
