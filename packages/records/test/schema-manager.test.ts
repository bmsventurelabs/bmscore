/**
 * SchemaManager against a real PostgreSQL database.
 *
 * The assertions deliberately read the *catalogue* — information_schema, pg_indexes —
 * rather than the metadata rows we just wrote. Checking `core.fields` would only prove
 * we inserted what we intended; checking `information_schema.columns` proves the
 * column exists, with the type we claimed, on the table we claimed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MetadataCache } from '../src/metadata.js';
import { SchemaManager } from '../src/schema-manager.js';
import { CreateCollectionSchema, NewFieldSchema } from '../src/types.js';
import { CollectionInUseError } from '../src/errors.js';
import type { Actor } from '../src/types.js';
import { createTestTenant, describeTable, tableExists, type TestTenant } from './test-db.js';

const actor: Actor = { type: 'user', id: 'user_test' };
const context = { actor, requestId: 'req_test' };

let tenant: TestTenant;
let schema: SchemaManager;
let metadata: MetadataCache;

beforeAll(async () => {
  tenant = await createTestTenant('schema');
  metadata = new MetadataCache({ ttlMs: 1 });
  schema = new SchemaManager({ connections: tenant.connections, metadata });
}, 60_000);

afterAll(async () => {
  await tenant?.teardown();
});

describe('createCollection', () => {
  it('creates a real typed table, not an EAV or JSONB store', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Vehicles',
        fields: [
          { name: 'Registration', type: 'text' },
          { name: 'Mileage', type: 'number' },
          { name: 'Status', type: 'single_select', options: { choices: ['active', 'in_repair'] } },
        ],
      }),
      context,
    );

    expect(collection.key).toBe('vehicles');
    expect(collection.physicalTable).toBe(`collection_${String(collection.id)}`);

    const columns = await describeTable(tenant.client, 'data', collection.physicalTable);

    // The five system columns, then one real column per user field.
    expect(columns['id']).toBe('bigint');
    expect(columns['created_at']).toBe('timestamp with time zone');
    expect(columns['updated_at']).toBe('timestamp with time zone');
    expect(columns['created_by']).toBe('text');
    expect(columns['updated_by']).toBe('text');

    const [registration, mileage, status] = collection.fields;
    expect(columns[registration!.physicalColumn]).toBe('text');
    expect(columns[mileage!.physicalColumn]).toBe('numeric');
    expect(columns[status!.physicalColumn]).toBe('text');

    // No JSONB catch-all anywhere in the row.
    expect(Object.values(columns)).not.toContain('jsonb');
  });

  /**
   * plan.md line 642: "Never use customer-supplied names as SQL identifiers." These
   * names would each break or subvert a system that interpolated them.
   */
  it('survives names chosen to break SQL', async () => {
    const hostile = [
      '"; DROP TABLE data.collection_1; --',
      "Robert'); DROP TABLE students;--",
      'SELECT * FROM pg_shadow',
      'name with spaces',
      'UPPER_CASE',
      '../../etc/passwd',
      '日本語のコレクション',
      'x'.repeat(190),
    ];

    for (const name of hostile) {
      const collection = await schema.createCollection(
        tenant.scope,
        CreateCollectionSchema.parse({
          name,
          fields: [{ name, type: 'text' }],
        }),
        context,
      );

      // The physical objects are generated; the hostile string survives only as data.
      expect(collection.physicalTable).toMatch(/^collection_\d+$/);
      expect(collection.fields[0]!.physicalColumn).toMatch(/^field_\d+$/);
      expect(collection.name).toBe(name);

      await expect(tableExists(tenant.client, 'data', collection.physicalTable)).resolves.toBe(
        true,
      );
    }

    // Nothing was dropped along the way.
    const stillThere = await schema.getCollection(tenant.scope, 'vehicles');
    expect(stillThere.key).toBe('vehicles');
  });

  it('numbers colliding keys instead of failing', async () => {
    const first = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Assets' }),
      context,
    );
    const second = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Assets' }),
      context,
    );

    expect(first.key).toBe('assets');
    expect(second.key).toBe('assets_2');
  });

  it('rolls the metadata back when the DDL fails', async () => {
    const before = await schema.listCollections(tenant.scope);

    // A single_select with no choices is rejected after the collection row and table
    // have already been written inside the transaction.
    await expect(
      schema.createCollection(
        tenant.scope,
        CreateCollectionSchema.parse({
          name: 'Broken',
          fields: [{ name: 'Choice', type: 'single_select', options: { choices: [] } }],
        }),
        context,
      ),
    ).rejects.toThrow();

    metadata.invalidate(tenant.runtime.tenantId);
    const after = await schema.listCollections(tenant.scope);
    expect(after.length).toBe(before.length);
    expect(after.find((collection) => collection.name === 'Broken')).toBeUndefined();
  });
});

describe('fields', () => {
  it('adds a column to an existing collection without touching its data', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Sites', fields: [{ name: 'Label', type: 'text' }] }),
      context,
    );

    await tenant.client.query(
      `INSERT INTO data.${collection.physicalTable} (${collection.fields[0]!.physicalColumn}) VALUES ('depot')`,
    );

    const added = await schema.addField(
      tenant.scope,
      collection.key,
      NewFieldSchema.parse({ name: 'Opened', type: 'date' }),
      context,
    );

    const columns = await describeTable(tenant.client, 'data', collection.physicalTable);
    expect(columns[added.physicalColumn]).toBe('date');

    const rows = await tenant.client.query(`SELECT * FROM data.${collection.physicalTable}`);
    expect(rows.rowCount).toBe(1);
  });

  /**
   * `CREATE INDEX CONCURRENTLY` cannot run inside a transaction, so a unique field
   * added to a collection that already has rows takes the deferred path.
   */
  it('builds a unique index concurrently on a populated collection', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Parts', fields: [{ name: 'Label', type: 'text' }] }),
      context,
    );

    await tenant.client.query(
      `INSERT INTO data.${collection.physicalTable} (${collection.fields[0]!.physicalColumn}) VALUES ('bolt'), ('nut')`,
    );

    const added = await schema.addField(
      tenant.scope,
      collection.key,
      NewFieldSchema.parse({ name: 'Part Number', type: 'text', unique: true }),
      context,
    );

    const indexes = await tenant.client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'data' AND tablename = $1`,
      [collection.physicalTable],
    );
    const unique = indexes.rows.find((row) => row.indexdef.includes(added.physicalColumn));
    expect(unique?.indexdef).toContain('CREATE UNIQUE INDEX');

    const managed = await tenant.client.query<{ status: string; reason: string }>(
      `SELECT status, reason FROM core.managed_indexes WHERE field_id = $1`,
      [added.id],
    );
    expect(managed.rows[0]).toEqual({ status: 'active', reason: 'unique_field' });

    // And it actually constrains.
    await tenant.client.query(
      `INSERT INTO data.${collection.physicalTable} (${added.physicalColumn}) VALUES ('P-1')`,
    );
    await expect(
      tenant.client.query(
        `INSERT INTO data.${collection.physicalTable} (${added.physicalColumn}) VALUES ('P-1')`,
      ),
    ).rejects.toThrow(/duplicate key/);
  });

  /**
   * The behaviour this asserted before soft delete was "drops the column", and the
   * change is the point of the stage rather than a regression: a dropped column takes
   * every value in it, so restoring the field afterwards could only ever hand back an
   * empty column. Delete and drop are now two operations, and this is the pair of them.
   */
  it('keeps the column when a field is deleted, and drops it only on purge', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Crews',
        fields: [
          { name: 'Label', type: 'text' },
          { name: 'Temporary', type: 'boolean' },
        ],
      }),
      context,
    );

    const temporary = collection.fields[1]!;
    await schema.deleteField(tenant.scope, collection.key, temporary.key, context);

    // Gone from metadata...
    const afterDelete = await schema.getCollection(tenant.scope, collection.key);
    expect(afterDelete.fields.map((field) => field.key)).not.toContain(temporary.key);

    // ...and still physically there, which is what makes restore possible.
    const columns = await describeTable(tenant.client, 'data', collection.physicalTable);
    expect(columns[temporary.physicalColumn]).toBe('boolean');

    await schema.purgeField(tenant.scope, collection.key, temporary.key);

    const purged = await describeTable(tenant.client, 'data', collection.physicalTable);
    expect(purged[temporary.physicalColumn]).toBeUndefined();
    expect(Object.keys(purged)).toContain(collection.fields[0]!.physicalColumn);
  });

  it('restores a deleted field, with its data intact', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Depots',
        fields: [
          { name: 'Label', type: 'text' },
          { name: 'Code', type: 'text' },
        ],
      }),
      context,
    );

    const code = collection.fields[1]!;
    await tenant.client.query(
      `INSERT INTO data.${collection.physicalTable} (${collection.fields[0]!.physicalColumn}, ${code.physicalColumn})
       VALUES ('Depot A', 'DP-1')`,
    );

    await schema.deleteField(tenant.scope, collection.key, code.key, context);
    await schema.restoreField(tenant.scope, collection.key, code.key, context);

    const restored = await schema.getCollection(tenant.scope, collection.key);
    expect(restored.fields.map((field) => field.key)).toContain(code.key);

    // The value survived, because the column never went anywhere.
    const rows = await tenant.client.query<{ value: string }>(
      `SELECT ${code.physicalColumn} AS value FROM data.${collection.physicalTable}`,
    );
    expect(rows.rows[0]?.value).toBe('DP-1');
  });

  it('frees a deleted field key for reuse, and refuses to restore over the new one', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Routes', fields: [{ name: 'Label', type: 'text' }] }),
      context,
    );

    const added = await schema.addField(
      tenant.scope,
      collection.key,
      { name: 'Stage', type: 'text', required: false, unique: false, options: {} },
      context,
    );

    await schema.deleteField(tenant.scope, collection.key, added.key, context);

    // The partial unique index is what makes this possible: the tombstone no longer
    // occupies the key.
    const replacement = await schema.addField(
      tenant.scope,
      collection.key,
      { name: 'Stage', type: 'number', required: false, unique: false, options: {} },
      context,
    );
    expect(replacement.key).toBe(added.key);
    expect(replacement.physicalColumn).not.toBe(added.physicalColumn);

    await expect(
      schema.restoreField(tenant.scope, collection.key, added.key, context),
    ).rejects.toThrow();
  });

  it('renames only the display name, never the physical column', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Jobs', fields: [{ name: 'Title', type: 'text' }] }),
      context,
    );
    const original = collection.fields[0]!;

    const renamed = await schema.renameField(
      tenant.scope,
      collection.key,
      original.key,
      { name: 'Job Title' },
      context,
    );

    expect(renamed.name).toBe('Job Title');
    expect(renamed.key).toBe(original.key);
    expect(renamed.physicalColumn).toBe(original.physicalColumn);
  });
});

describe('relationships', () => {
  it('creates a junction table that cascades from both sides', async () => {
    const technicians = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Technicians',
        fields: [{ name: 'Name', type: 'text' }],
      }),
      context,
    );
    const machines = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Machines',
        fields: [
          { name: 'Name', type: 'text' },
          { name: 'Technicians', type: 'relationship', relatedCollection: technicians.key },
        ],
      }),
      context,
    );

    const link = machines.fields[1]!;
    expect(link.physicalColumn).toBe(`rel_${String(link.id)}`);
    await expect(tableExists(tenant.client, 'data', link.physicalColumn)).resolves.toBe(true);

    // Many-to-many really is many-to-many.
    const tech = await tenant.client.query<{ id: string }>(
      `INSERT INTO data.${technicians.physicalTable} DEFAULT VALUES RETURNING id::text AS id`,
    );
    const tech2 = await tenant.client.query<{ id: string }>(
      `INSERT INTO data.${technicians.physicalTable} DEFAULT VALUES RETURNING id::text AS id`,
    );
    const machine = await tenant.client.query<{ id: string }>(
      `INSERT INTO data.${machines.physicalTable} DEFAULT VALUES RETURNING id::text AS id`,
    );

    await tenant.client.query(
      `INSERT INTO data.${link.physicalColumn} (source_record_id, target_record_id) VALUES ($1, $2), ($1, $3)`,
      [machine.rows[0]!.id, tech.rows[0]!.id, tech2.rows[0]!.id],
    );

    // Deleting a target removes only its own link.
    await tenant.client.query(`DELETE FROM data.${technicians.physicalTable} WHERE id = $1`, [
      tech.rows[0]!.id,
    ]);
    const remaining = await tenant.client.query(`SELECT * FROM data.${link.physicalColumn}`);
    expect(remaining.rowCount).toBe(1);
  });

  it('blocks deleting a collection another collection still links to', async () => {
    const parts = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Spares' }),
      context,
    );
    await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Repairs',
        fields: [{ name: 'Spares Used', type: 'relationship', relatedCollection: parts.key }],
      }),
      context,
    );

    await expect(schema.deleteCollection(tenant.scope, parts.key, context)).rejects.toThrow(
      CollectionInUseError,
    );

    // The collection and its table are untouched by the refusal.
    await expect(tableExists(tenant.client, 'data', parts.physicalTable)).resolves.toBe(true);
  });

  it('keeps its tables on delete and drops them on purge, leaving the target alone', async () => {
    const targets = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Depots' }),
      context,
    );
    const owner = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Routes',
        fields: [{ name: 'Depots', type: 'relationship', relatedCollection: targets.key }],
      }),
      context,
    );
    const junction = owner.fields[0]!.physicalColumn;

    await schema.deleteCollection(tenant.scope, owner.key, context);

    // Invisible, and entirely intact — this is the difference the stage introduces.
    const visible = await schema.listCollections(tenant.scope);
    expect(visible.map((collection) => collection.key)).not.toContain(owner.key);
    await expect(tableExists(tenant.client, 'data', junction)).resolves.toBe(true);
    await expect(tableExists(tenant.client, 'data', owner.physicalTable)).resolves.toBe(true);

    await schema.purgeCollection(tenant.scope, owner.key);

    await expect(tableExists(tenant.client, 'data', junction)).resolves.toBe(false);
    await expect(tableExists(tenant.client, 'data', owner.physicalTable)).resolves.toBe(false);
    // The target survives both.
    await expect(tableExists(tenant.client, 'data', targets.physicalTable)).resolves.toBe(true);
  });

  it('restores a deleted collection and everything that went down with it', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Shifts',
        fields: [
          { name: 'Label', type: 'text' },
          { name: 'Hours', type: 'number' },
        ],
      }),
      context,
    );

    await schema.deleteCollection(tenant.scope, collection.key, context);
    expect((await schema.listTrash(tenant.scope)).collections.map((c) => c.key)).toContain(
      collection.key,
    );

    await schema.restoreCollection(tenant.scope, collection.key, context);

    const restored = await schema.getCollection(tenant.scope, collection.key);
    // Both fields come back — they were tombstoned with the collection, so restoring
    // it restores them rather than leaving a collection with nothing in it.
    expect(restored.fields.map((field) => field.key).sort()).toEqual(
      collection.fields.map((field) => field.key).sort(),
    );
  });

  it('refuses to purge a collection that is not in the trash', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Live' }),
      context,
    );

    // The guard that matters most in this file: a purge that could reach a live
    // collection would be one argument away from the worst bug in the platform.
    await expect(schema.purgeCollection(tenant.scope, collection.key)).rejects.toThrow();
    await expect(tableExists(tenant.client, 'data', collection.physicalTable)).resolves.toBe(true);
  });

  it('frees a deleted collection key, and refuses to restore over the replacement', async () => {
    const original = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Vehicles' }),
      context,
    );

    await schema.deleteCollection(tenant.scope, original.key, context);

    const replacement = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Vehicles' }),
      context,
    );
    expect(replacement.key).toBe(original.key);
    expect(replacement.physicalTable).not.toBe(original.physicalTable);

    await expect(schema.restoreCollection(tenant.scope, original.key, context)).rejects.toThrow();
  });
});

describe('audit', () => {
  it('records schema changes in the same transaction that made them', async () => {
    const collection = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Audited' }),
      context,
    );

    const events = await tenant.client.query<{
      action: string;
      actor_id: string;
      request_id: string;
    }>(
      `SELECT action, actor_id, request_id FROM core.audit_events
        WHERE resource_type = 'collection' AND resource_id = $1`,
      [collection.key],
    );

    expect(events.rows).toEqual([
      { action: 'collection.created', actor_id: 'user_test', request_id: 'req_test' },
    ]);
  });
});
