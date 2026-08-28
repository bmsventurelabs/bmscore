/**
 * RecordEngine against a real PostgreSQL database.
 *
 * The point of these is round-trip fidelity and query correctness — the things a
 * mocked pool cannot tell you: that a NUMERIC survives as a number, that a DATE does
 * not shift a day, that keyset pagination visits every row exactly once, and that
 * many-to-many links resolve.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MetadataCache } from '../src/metadata.js';
import { SchemaManager } from '../src/schema-manager.js';
import { RecordEngine } from '../src/record-engine.js';
import { CreateCollectionSchema, ListQuerySchema } from '../src/types.js';
import { DuplicateValueError, InvalidFieldValueError, RecordNotFoundError } from '../src/errors.js';
import type { Actor, CollectionMetadata, LinkedRecord, ListQuery } from '../src/types.js';
import { createTestTenant, type TestTenant } from './test-db.js';

const actor: Actor = { type: 'user', id: 'user_test' };
const context = { actor, requestId: 'req_test' };

let tenant: TestTenant;
let schema: SchemaManager;
let records: RecordEngine;
let vehicles: CollectionMetadata;

function query(overrides: Partial<ListQuery> = {}): ListQuery {
  return ListQuerySchema.parse(overrides);
}

beforeAll(async () => {
  tenant = await createTestTenant('engine');
  const metadata = new MetadataCache({ ttlMs: 1 });
  schema = new SchemaManager({ connections: tenant.connections, metadata });
  records = new RecordEngine({ connections: tenant.connections, metadata });

  vehicles = await schema.createCollection(
    tenant.scope,
    CreateCollectionSchema.parse({
      name: 'Vehicles',
      fields: [
        { name: 'Registration', type: 'text', required: true },
        { name: 'Mileage', type: 'number' },
        { name: 'Status', type: 'single_select', options: { choices: ['active', 'in_repair'] } },
        { name: 'Roadworthy', type: 'boolean' },
        { name: 'Last Service', type: 'date' },
        { name: 'Inspected At', type: 'datetime' },
      ],
    }),
    context,
  );
}, 60_000);

afterAll(async () => {
  await tenant?.teardown();
});

describe('round trip', () => {
  it('preserves every scalar type through create and read', async () => {
    const created = await records.createRecord(
      tenant.scope,
      vehicles.key,
      {
        registration: 'CA 123-456',
        mileage: 120_500.75,
        status: 'active',
        roadworthy: true,
        last_service: '2025-03-01',
        inspected_at: '2025-03-01T08:30:00.000Z',
      },
      context,
    );

    expect(created.fields['registration']).toBe('CA 123-456');
    expect(created.fields['mileage']).toBe(120_500.75);
    expect(created.fields['status']).toBe('active');
    expect(created.fields['roadworthy']).toBe(true);
    expect(created.fields['inspected_at']).toBe('2025-03-01T08:30:00.000Z');

    /**
     * The DATE footgun: node-postgres parses DATE into a JS Date at *local* midnight,
     * so without the ::text cast in the projection this reads back as 2025-02-28 in
     * any timezone west of UTC.
     */
    expect(created.fields['last_service']).toBe('2025-03-01');

    const fetched = await records.getRecord(tenant.scope, vehicles.key, created.id);
    expect(fetched).toEqual(created);
    expect(fetched.created_by).toBe('user_test');
  });

  it('updates only the fields supplied', async () => {
    const created = await records.createRecord(
      tenant.scope,
      vehicles.key,
      { registration: 'CA 999-000', mileage: 10 },
      context,
    );

    const updated = await records.updateRecord(
      tenant.scope,
      vehicles.key,
      created.id,
      { mileage: 25 },
      context,
    );

    expect(updated.fields['mileage']).toBe(25);
    expect(updated.fields['registration']).toBe('CA 999-000');
    expect(updated.updated_at >= created.updated_at).toBe(true);
  });

  it('deletes', async () => {
    const created = await records.createRecord(
      tenant.scope,
      vehicles.key,
      { registration: 'CA 111-111' },
      context,
    );

    await records.deleteRecord(tenant.scope, vehicles.key, created.id, context);
    await expect(records.getRecord(tenant.scope, vehicles.key, created.id)).rejects.toThrow(
      RecordNotFoundError,
    );
  });
});

describe('validation', () => {
  it('requires required fields on create', async () => {
    await expect(
      records.createRecord(tenant.scope, vehicles.key, { mileage: 1 }, context),
    ).rejects.toThrow(InvalidFieldValueError);
  });

  it('rejects unknown fields rather than silently dropping them', async () => {
    await expect(
      records.createRecord(
        tenant.scope,
        vehicles.key,
        { registration: 'CA 1', nonexistent: 'x' },
        context,
      ),
    ).rejects.toThrow(/no such field/);
  });

  it('rejects a single_select value outside its choices', async () => {
    await expect(
      records.createRecord(
        tenant.scope,
        vehicles.key,
        { registration: 'CA 2', status: 'scrapped' },
        context,
      ),
    ).rejects.toThrow(/not one of the configured choices/);
  });

  it('rejects an impossible calendar date', async () => {
    await expect(
      records.createRecord(
        tenant.scope,
        vehicles.key,
        { registration: 'CA 3', last_service: '2025-02-30' },
        context,
      ),
    ).rejects.toThrow(/not a real calendar date/);
  });

  it('rejects a record id that is not a number', async () => {
    await expect(records.getRecord(tenant.scope, vehicles.key, '1 OR 1=1')).rejects.toThrow(
      InvalidFieldValueError,
    );
  });
});

describe('database integrity errors', () => {
  /**
   * Uniqueness can only be enforced by the database — an application-level check would
   * lose the race. The rejection is therefore a Postgres error, and the value of
   * translating it is that the caller gets a 409 naming the field instead of a 500.
   */
  it('reports a duplicate unique value as a conflict naming the field', async () => {
    const plates = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Plates',
        fields: [{ name: 'Plate Number', type: 'text', unique: true }],
      }),
      context,
    );

    await records.createRecord(tenant.scope, plates.key, { plate_number: 'CA 1' }, context);

    await expect(
      records.createRecord(tenant.scope, plates.key, { plate_number: 'CA 1' }, context),
    ).rejects.toThrow(DuplicateValueError);

    await expect(
      records.createRecord(tenant.scope, plates.key, { plate_number: 'CA 1' }, context),
    ).rejects.toThrow(/already has this Plate Number/);

    // A different value is still accepted, so the constraint is not blanket-rejecting.
    await expect(
      records.createRecord(tenant.scope, plates.key, { plate_number: 'CA 2' }, context),
    ).resolves.toBeDefined();
  });

  it('surfaces the conflict on update too', async () => {
    const codes = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Codes',
        fields: [{ name: 'Code', type: 'text', unique: true }],
      }),
      context,
    );

    await records.createRecord(tenant.scope, codes.key, { code: 'A' }, context);
    const second = await records.createRecord(tenant.scope, codes.key, { code: 'B' }, context);

    await expect(
      records.updateRecord(tenant.scope, codes.key, second.id, { code: 'A' }, context),
    ).rejects.toThrow(DuplicateValueError);
  });
});

describe('querying', () => {
  let fleet: CollectionMetadata;

  beforeAll(async () => {
    fleet = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Fleet',
        fields: [
          { name: 'Name', type: 'text' },
          { name: 'Mileage', type: 'number' },
        ],
      }),
      context,
    );

    // Two rows deliberately have no mileage, to exercise the NULL block in the
    // keyset predicate.
    const rows: { name: string; mileage: number | null }[] = [
      { name: 'alpha', mileage: 300 },
      { name: 'bravo', mileage: 100 },
      { name: 'charlie', mileage: 200 },
      { name: 'delta', mileage: null },
      { name: 'echo', mileage: null },
    ];

    for (const row of rows) {
      await records.createRecord(
        tenant.scope,
        fleet.key,
        { name: row.name, mileage: row.mileage },
        context,
      );
    }
  });

  it('filters', async () => {
    const page = await records.listRecords(
      tenant.scope,
      fleet.key,
      query({ filters: [{ field: 'mileage', operator: 'gte', value: 200 }] }),
    );

    expect(page.records.map((record) => record.fields['name']).sort()).toEqual([
      'alpha',
      'charlie',
    ]);
  });

  it('filters text case-insensitively without treating % as a wildcard', async () => {
    await records.createRecord(tenant.scope, fleet.key, { name: '50% loaded' }, context);

    const literal = await records.listRecords(
      tenant.scope,
      fleet.key,
      query({ filters: [{ field: 'name', operator: 'contains', value: '50%' }] }),
    );
    expect(literal.records).toHaveLength(1);

    // A bare % must not match everything.
    const wildcard = await records.listRecords(
      tenant.scope,
      fleet.key,
      query({ filters: [{ field: 'name', operator: 'contains', value: '%' }] }),
    );
    expect(wildcard.records).toHaveLength(1);
  });

  it('sorts with nulls last in both directions', async () => {
    const ascending = await records.listRecords(
      tenant.scope,
      fleet.key,
      query({ sort: { field: 'mileage', direction: 'asc' }, limit: 100 }),
    );
    const mileages = ascending.records.map((record) => record.fields['mileage']);

    expect(mileages.slice(0, 3)).toEqual([100, 200, 300]);
    expect(mileages.slice(3).every((value) => value === null)).toBe(true);
  });

  /**
   * The property that matters for keyset pagination: walking the cursors visits every
   * row exactly once, including across the boundary into the trailing NULL block.
   */
  it('paginates over every row exactly once', async () => {
    for (const direction of ['asc', 'desc'] as const) {
      const seen: string[] = [];
      let cursor: string | null = null;

      do {
        const page: Awaited<ReturnType<typeof records.listRecords>> = await records.listRecords(
          tenant.scope,
          fleet.key,
          query({ sort: { field: 'mileage', direction }, limit: 2, cursor }),
        );
        seen.push(...page.records.map((record) => record.id));
        cursor = page.next_cursor;
      } while (cursor);

      const total = await records.listRecords(tenant.scope, fleet.key, query({ limit: 100 }));
      expect(new Set(seen).size, direction).toBe(seen.length);
      expect(seen.length, direction).toBe(total.records.length);
    }
  });

  it('paginates in insertion order by default', async () => {
    const first = await records.listRecords(tenant.scope, fleet.key, query({ limit: 2 }));
    expect(first.has_more).toBe(true);
    expect(first.next_cursor).not.toBeNull();

    const second = await records.listRecords(
      tenant.scope,
      fleet.key,
      query({ limit: 2, cursor: first.next_cursor }),
    );

    const firstIds = first.records.map((record) => record.id);
    const secondIds = second.records.map((record) => record.id);
    expect(firstIds.some((id) => secondIds.includes(id))).toBe(false);
    expect(Number(secondIds[0])).toBeGreaterThan(Number(firstIds[1]));
  });
});

describe('relationships', () => {
  it('links one record to many and reads them back with labels', async () => {
    const technicians = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Techs', fields: [{ name: 'Name', type: 'text' }] }),
      context,
    );
    const jobs = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Job Cards',
        fields: [
          { name: 'Title', type: 'text' },
          { name: 'Assigned', type: 'relationship', relatedCollection: technicians.key },
        ],
      }),
      context,
    );

    const ann = await records.createRecord(tenant.scope, technicians.key, { name: 'Ann' }, context);
    const bo = await records.createRecord(tenant.scope, technicians.key, { name: 'Bo' }, context);
    const cid = await records.createRecord(tenant.scope, technicians.key, { name: 'Cid' }, context);

    const job = await records.createRecord(
      tenant.scope,
      jobs.key,
      { title: 'Replace pump', assigned: [ann.id, bo.id] },
      context,
    );

    const assigned = job.fields['assigned'] as LinkedRecord[];
    expect(assigned.map((link) => link.label).sort()).toEqual(['Ann', 'Bo']);

    // A second job may use the same technician — many-to-many, not one-to-many.
    const other = await records.createRecord(
      tenant.scope,
      jobs.key,
      { title: 'Service brakes', assigned: [ann.id] },
      context,
    );
    expect((other.fields['assigned'] as LinkedRecord[])[0]!.label).toBe('Ann');

    // Writing the field replaces the whole set.
    const reassigned = await records.updateRecord(
      tenant.scope,
      jobs.key,
      job.id,
      { assigned: [bo.id, cid.id] },
      context,
    );
    expect(
      (reassigned.fields['assigned'] as LinkedRecord[]).map((link) => link.label).sort(),
    ).toEqual(['Bo', 'Cid']);

    // Clearing it empties the set.
    const cleared = await records.updateRecord(
      tenant.scope,
      jobs.key,
      job.id,
      { assigned: [] },
      context,
    );
    expect(cleared.fields['assigned']).toEqual([]);
  });

  it('rejects links to records that do not exist', async () => {
    const targets = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'Depots B' }),
      context,
    );
    const owners = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Routes B',
        fields: [{ name: 'Depots', type: 'relationship', relatedCollection: targets.key }],
      }),
      context,
    );

    await expect(
      records.createRecord(tenant.scope, owners.key, { depots: ['999999'] }, context),
    ).rejects.toThrow(/no such record/);
  });

  it('filters by linked record', async () => {
    const people = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({ name: 'People', fields: [{ name: 'Name', type: 'text' }] }),
      context,
    );
    const tickets = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Tickets',
        fields: [
          { name: 'Title', type: 'text' },
          { name: 'Owner', type: 'relationship', relatedCollection: people.key },
        ],
      }),
      context,
    );

    const person = await records.createRecord(tenant.scope, people.key, { name: 'Zoe' }, context);
    await records.createRecord(
      tenant.scope,
      tickets.key,
      { title: 'Mine', owner: [person.id] },
      context,
    );
    await records.createRecord(tenant.scope, tickets.key, { title: 'Unowned' }, context);

    const linked = await records.listRecords(
      tenant.scope,
      tickets.key,
      query({ filters: [{ field: 'owner', operator: 'links_to', value: person.id }] }),
    );
    expect(linked.records.map((record) => record.fields['title'])).toEqual(['Mine']);

    const unlinked = await records.listRecords(
      tenant.scope,
      tickets.key,
      query({ filters: [{ field: 'owner', operator: 'is_empty' }] }),
    );
    expect(unlinked.records.map((record) => record.fields['title'])).toEqual(['Unowned']);
  });
});

describe('files', () => {
  it('refuses to set a file field through a record write', async () => {
    const evidence = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Evidence',
        fields: [
          { name: 'Note', type: 'text' },
          { name: 'Photos', type: 'file' },
        ],
      }),
      context,
    );

    await expect(
      records.createRecord(tenant.scope, evidence.key, { note: 'x', photos: ['1'] }, context),
    ).rejects.toThrow(/file fields are set by uploading/);

    // It still reads back as an empty list.
    const created = await records.createRecord(tenant.scope, evidence.key, { note: 'x' }, context);
    expect(created.fields['photos']).toEqual([]);
  });
});

describe('audit', () => {
  it('records every record mutation', async () => {
    const created = await records.createRecord(
      tenant.scope,
      vehicles.key,
      { registration: 'CA audit' },
      context,
    );
    await records.updateRecord(tenant.scope, vehicles.key, created.id, { mileage: 5 }, context);
    await records.deleteRecord(tenant.scope, vehicles.key, created.id, context);

    const events = await tenant.client.query<{ action: string }>(
      `SELECT action FROM core.audit_events
        WHERE resource_type = 'record' AND resource_id = $1
        ORDER BY id`,
      [`${vehicles.key}:${created.id}`],
    );

    expect(events.rows.map((row) => row.action)).toEqual([
      'record.created',
      'record.updated',
      'record.deleted',
    ]);
  });
});

describe('trash, restore and purge', () => {
  /**
   * The properties soft delete has to hold, against real DDL.
   *
   * The one that matters most is the first: "deleted" has to mean *invisible to every
   * read*, not "flagged and filtered wherever somebody remembered". Reads that go
   * through different code paths — a list, a get, a link hydration — are checked
   * separately here for exactly that reason.
   */
  let trashables: CollectionMetadata;

  beforeAll(async () => {
    trashables = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Trashables',
        fields: [
          { name: 'Label', type: 'text', required: true },
          { name: 'Serial', type: 'text', unique: true },
        ],
      }),
      context,
    );
  });

  async function create(label: string, serial?: string) {
    return records.createRecord(
      tenant.scope,
      trashables.key,
      { label, ...(serial === undefined ? {} : { serial }) },
      context,
    );
  }

  it('disappears from list and get, and comes back from both', async () => {
    const record = await create('Vanishing');

    await records.deleteRecord(tenant.scope, trashables.key, record.id, context);

    const page = await records.listRecords(tenant.scope, trashables.key, query());
    expect(page.records.map((row) => row.id)).not.toContain(record.id);
    await expect(records.getRecord(tenant.scope, trashables.key, record.id)).rejects.toBeInstanceOf(
      RecordNotFoundError,
    );

    await records.restoreRecord(tenant.scope, trashables.key, record.id, context);

    const after = await records.listRecords(tenant.scope, trashables.key, query());
    expect(after.records.map((row) => row.id)).toContain(record.id);
    const fetched = await records.getRecord(tenant.scope, trashables.key, record.id);
    expect(fetched.fields['label']).toBe('Vanishing');
  });

  it('refuses a second delete, so deleting twice is a 404 rather than a silent no-op', async () => {
    const record = await create('Twice');
    await records.deleteRecord(tenant.scope, trashables.key, record.id, context);

    await expect(
      records.deleteRecord(tenant.scope, trashables.key, record.id, context),
    ).rejects.toBeInstanceOf(RecordNotFoundError);
  });

  it('refuses to update a record in the trash', async () => {
    const record = await create('Frozen');
    await records.deleteRecord(tenant.scope, trashables.key, record.id, context);

    await expect(
      records.updateRecord(tenant.scope, trashables.key, record.id, { label: 'Changed' }, context),
    ).rejects.toBeInstanceOf(RecordNotFoundError);
  });

  it('frees a unique value while deleted, and refuses the restore that would collide', async () => {
    const first = await create('Original', 'SN-100');
    await records.deleteRecord(tenant.scope, trashables.key, first.id, context);

    // The partial unique index excludes tombstones, so the serial is available again.
    const second = await create('Replacement', 'SN-100');
    expect(second.fields['serial']).toBe('SN-100');

    // ...which means restoring the first one must fail rather than produce two rows
    // holding a value the schema says is unique.
    await expect(
      records.restoreRecord(tenant.scope, trashables.key, first.id, context),
    ).rejects.toBeInstanceOf(DuplicateValueError);

    await records.deleteRecord(tenant.scope, trashables.key, second.id, context);
  });

  it('lists the trash newest first, with a recognisable label', async () => {
    const record = await create('Listable');
    await records.deleteRecord(tenant.scope, trashables.key, record.id, context);

    const trash = await records.listDeletedRecords(tenant.scope, trashables.key);
    const entry = trash.find((row) => row.id === record.id);

    expect(entry).toBeDefined();
    expect(entry?.label).toBe('Listable');
    expect(entry?.deleted_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('purges only what is past the cutoff, and never a live row', async () => {
    const live = await create('Survivor');
    const doomed = await create('Doomed');
    await records.deleteRecord(tenant.scope, trashables.key, doomed.id, context);

    // Nothing is old enough yet.
    const none = await records.purgeDeletedRecords(
      tenant.scope,
      trashables.key,
      new Date(Date.now() - 60_000),
    );
    expect(none).toBe(0);

    const purged = await records.purgeDeletedRecords(
      tenant.scope,
      trashables.key,
      new Date(Date.now() + 60_000),
    );
    expect(purged).toBeGreaterThanOrEqual(1);

    // The live record is untouched — the sweep's predicate is `deleted_at IS NOT NULL`
    // first and the cutoff second, and getting that wrong destroys a customer's data.
    const fetched = await records.getRecord(tenant.scope, trashables.key, live.id);
    expect(fetched.fields['label']).toBe('Survivor');
    await expect(records.getRecord(tenant.scope, trashables.key, doomed.id)).rejects.toBeInstanceOf(
      RecordNotFoundError,
    );
  });

  it('stops rendering a link whose target has been deleted', async () => {
    const target = await create('Link target');
    const owner = await schema.createCollection(
      tenant.scope,
      CreateCollectionSchema.parse({
        name: 'Linkers',
        fields: [
          { name: 'Label', type: 'text' },
          { name: 'Thing', type: 'relationship', relatedCollection: trashables.key },
        ],
      }),
      context,
    );

    const linker = await records.createRecord(
      tenant.scope,
      owner.key,
      { label: 'Holder', thing: [target.id] },
      context,
    );

    const before = await records.getRecord(tenant.scope, owner.key, linker.id);
    expect((before.fields['thing'] as LinkedRecord[]).map((link) => link.id)).toContain(target.id);

    await records.deleteRecord(tenant.scope, trashables.key, target.id, context);

    // The junction row is still there — nothing cascaded, because nothing was deleted.
    // The hydration join is what has to exclude it, and this is the check that the
    // predicate went into the JOIN rather than being forgotten.
    const after = await records.getRecord(tenant.scope, owner.key, linker.id);
    expect(after.fields['thing'] as LinkedRecord[]).toEqual([]);
  });
});
