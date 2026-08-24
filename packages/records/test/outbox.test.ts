/**
 * The transactional outbox, against a real PostgreSQL database (plan.md §20).
 *
 * Two properties are worth testing and one is worth testing carefully:
 *
 *   - every mutation writes exactly one outbox row, describing what changed;
 *   - the row and the record commit together, so a rolled-back mutation leaves no event;
 *   - a publisher that throws does not fail the mutation, and leaves the row `pending`
 *     for the reconciler.
 *
 * The third is the one that matters. It is the difference between "the queue was
 * briefly unreachable" and "the user's write failed".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventPublisher, QueueMessage } from '@bmscore/events';
import { MetadataCache } from '../src/metadata.js';
import { SchemaManager } from '../src/schema-manager.js';
import { RecordEngine } from '../src/record-engine.js';
import { CreateCollectionSchema } from '../src/types.js';
import type { Actor, CollectionMetadata } from '../src/types.js';
import { createTestTenant, type TestTenant } from './test-db.js';

const actor: Actor = { type: 'user', id: 'user_outbox' };
const context = { actor, requestId: 'req_outbox' };

class RecordingPublisher implements EventPublisher {
  readonly sent: QueueMessage[] = [];
  failNext = false;

  publish(message: QueueMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('queue unreachable'));
    }
    this.sent.push(message);
    return Promise.resolve();
  }
}

let tenant: TestTenant;
let records: RecordEngine;
let publisher: RecordingPublisher;
let vehicles: CollectionMetadata;

interface OutboxRow {
  id: string;
  event_type: string;
  status: string;
  payload: { collection: string; record_id: string; fields?: string[] };
}

async function outboxRows(): Promise<OutboxRow[]> {
  const result = await tenant.client.query<OutboxRow>(
    `SELECT id::text AS id, event_type, status, payload FROM core.outbox ORDER BY id`,
  );
  return result.rows;
}

beforeAll(async () => {
  tenant = await createTestTenant('outbox');
  publisher = new RecordingPublisher();
  const metadata = new MetadataCache({ ttlMs: 1 });
  const schema = new SchemaManager({ connections: tenant.connections, metadata });
  records = new RecordEngine({
    connections: tenant.connections,
    metadata,
    eventPublisher: publisher,
  });

  vehicles = await schema.createCollection(
    tenant.runtime,
    CreateCollectionSchema.parse({
      name: 'Vehicles',
      fields: [
        { name: 'Registration', type: 'text', required: true },
        { name: 'Status', type: 'single_select', options: { choices: ['active', 'in_repair'] } },
      ],
    }),
    context,
  );
}, 60_000);

afterAll(async () => {
  await tenant?.teardown();
});

describe('mutations produce events', () => {
  it('writes one outbox row per mutation and publishes it', async () => {
    const created = await records.createRecord(
      tenant.runtime,
      vehicles.key,
      { registration: 'CA 111-111', status: 'active' },
      context,
    );
    await records.updateRecord(
      tenant.runtime,
      vehicles.key,
      created.id,
      { status: 'in_repair' },
      context,
    );
    await records.deleteRecord(tenant.runtime, vehicles.key, created.id, context);

    const rows = await outboxRows();
    expect(rows.map((row) => row.event_type)).toEqual([
      'record.created',
      'record.updated',
      'record.deleted',
    ]);

    // The payload has to carry enough for a worker to route the event without the
    // record in front of it: which collection, which record, and what changed.
    expect(rows[0]?.payload.collection).toBe(vehicles.key);
    expect(rows[0]?.payload.record_id).toBe(created.id);
    expect(rows[1]?.payload.fields).toEqual(['status']);

    // A successful publish must clear the row, or the reconciler would send it again
    // on every sweep for the life of the tenant.
    expect(rows.map((row) => row.status)).toEqual(['published', 'published', 'published']);

    const published = publisher.sent.filter((m) => m.type === 'record_event');
    expect(published).toHaveLength(3);
    expect(published[0]).toMatchObject({
      tenantId: tenant.runtime.tenantId,
      organisationId: tenant.runtime.organisationId,
      eventType: 'record.created',
      eventId: Number(rows[0]?.id),
    });
  });
});

describe('atomicity', () => {
  it('writes no event when the mutation rolls back', async () => {
    const before = (await outboxRows()).length;

    // A required field left unset fails inside the transaction, after the metadata
    // lookup and before commit.
    await expect(
      records.createRecord(tenant.runtime, vehicles.key, { status: 'active' }, context),
    ).rejects.toThrow();

    expect((await outboxRows()).length).toBe(before);
  });
});

describe('publish failure', () => {
  it('does not fail the mutation, and leaves the row pending', async () => {
    publisher.failNext = true;

    const created = await records.createRecord(
      tenant.runtime,
      vehicles.key,
      { registration: 'CA 222-222', status: 'active' },
      context,
    );
    expect(created.id).toBeTruthy();

    const row = (await outboxRows()).at(-1);
    expect(row?.event_type).toBe('record.created');
    // Still pending: the reconciler is what publishes it now (plan.md §22).
    expect(row?.status).toBe('pending');

    // And the record itself is really there — the write was never in doubt.
    const readBack = await records.getRecord(tenant.runtime, vehicles.key, created.id);
    expect(readBack.fields.registration).toBe('CA 222-222');
  });
});
