/**
 * Outbox recovery, against a real PostgreSQL database (plan.md §22, Phase 6 "outbox
 * recovery").
 *
 * `packages/records/test/outbox.test.ts` already proves the *write* side: a mutation and
 * its outbox row commit together, and a publisher that throws leaves the row `pending`.
 * What had no test at all is the half that makes `pending` a promise rather than a leak —
 * the reconciler that later finds those rows and publishes them.
 *
 * Four properties are worth proving, and they are proven against real SQL because all
 * four *are* SQL:
 *
 *   - a pending row is published and marked, and a second sweep does not resend it;
 *   - a publish that fails backs the row off instead of losing it or spinning on it;
 *   - two workers sweeping the same tenant take disjoint work — this is the one that
 *     matters, because `FOR UPDATE SKIP LOCKED` is the only thing standing between
 *     "the ECS service scaled to two tasks" and "every event published twice";
 *   - a sweep that dies after publishing leaves its rows `pending`, not lost.
 *
 * The last one is at-least-once on purpose: the row comes back and is published again.
 * That is the trade the outbox makes — SQS deduplication absorbs the repeat, and a lost
 * event has no such remedy.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ControlPlane, TenantRegistryEntry } from '@bmscore/control-plane';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import { OutboxReconciler } from '../src/outbox-reconciler.js';
import type { EventPublisher } from '../src/event-publisher.js';
import type { QueueMessage } from '../src/types.js';
import { createTestTenant, freshConnections, type TestTenant } from './test-db.js';

let tenant: TestTenant;

/** Collects what was sent, and can be made to fail or to block mid-sweep. */
class ControllablePublisher implements EventPublisher {
  readonly sent: QueueMessage[] = [];
  failWith?: Error;
  /** When set, the first publish waits on it — used to hold a transaction open. */
  gate?: Promise<void>;
  private gateOpened?: () => void;

  /** Resolves once the first gated publish has actually started. */
  readonly firstPublishStarted: Promise<void>;
  private announceFirstPublish!: () => void;

  constructor() {
    this.firstPublishStarted = new Promise<void>((resolve) => {
      this.announceFirstPublish = resolve;
    });
  }

  /** Blocks every publish until `release()` is called. */
  block(): void {
    this.gate = new Promise<void>((resolve) => {
      this.gateOpened = resolve;
    });
  }

  release(): void {
    this.gateOpened?.();
  }

  async publish(message: QueueMessage): Promise<void> {
    this.announceFirstPublish();
    if (this.gate) await this.gate;
    if (this.failWith) throw this.failWith;
    this.sent.push(message);
  }
}

interface OutboxRow {
  id: string;
  event_type: string;
  status: string;
  attempts: number;
  last_error: string | null;
  available_in_future: boolean;
}

async function outboxRows(): Promise<OutboxRow[]> {
  const result = await tenant.client.query<OutboxRow>(
    `SELECT id::text AS id,
            event_type,
            status,
            attempts,
            last_error,
            (available_at > now()) AS available_in_future
       FROM core.outbox
      ORDER BY id`,
  );
  return result.rows;
}

/** Writes `count` pending record events directly, as a committed mutation would have. */
async function seedPending(count: number, eventType = 'record.created'): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await tenant.client.query(
      `INSERT INTO core.outbox (event_type, payload) VALUES ($1, $2::jsonb)`,
      [eventType, JSON.stringify({ collection: 'work_orders', record_id: `rec_${String(index)}` })],
    );
  }
}

/** The registry row this tenant would have, were it registered for real. */
function registryEntry(status: TenantRegistryEntry['status'] = 'active'): TenantRegistryEntry {
  return {
    tenant_id: tenant.runtime.tenantId,
    organisation_id: tenant.runtime.organisationId,
    aws_region: tenant.runtime.awsRegion,
    cluster_identifier: tenant.runtime.clusterIdentifier,
    cluster_arn: `arn:aws:rds:::cluster/${tenant.runtime.clusterIdentifier}`,
    writer_endpoint: tenant.runtime.writerEndpoint,
    database_name: tenant.runtime.databaseName,
    runtime_secret_arn: tenant.runtime.secretArn,
    s3_bucket: tenant.runtime.bucketName,
    engine_version: '18.4',
    capacity_policy: 'standard',
    infra_mode: 'dedicated',
    plan_key: 'pro',
    plan_status: 'active',
    schema_version: tenant.runtime.schemaVersion,
    status,
    cell_id: 'default',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

/**
 * A control plane holding exactly this tenant.
 *
 * `listAll` is the only method the slow sweep uses; the rest of ControlPlane is not
 * reachable from here, which is why the cast is safe and is the same shape the resolver
 * and plans suites already use.
 */
function fakeControlPlane(status: TenantRegistryEntry['status'] = 'active'): ControlPlane {
  return {
    tenantRegistry: { listAll: () => Promise.resolve([registryEntry(status)]) },
  } as unknown as ControlPlane;
}

function reconciler(
  publisher: EventPublisher,
  controlPlane?: ControlPlane,
  connections: TenantConnectionManager = tenant.connections,
): OutboxReconciler {
  return new OutboxReconciler({
    connections,
    controlPlane: controlPlane ?? fakeControlPlane(),
    publisher,
  });
}

beforeAll(async () => {
  tenant = await createTestTenant('reconciler');
}, 60_000);

afterAll(async () => {
  await tenant?.teardown();
});

afterEach(async () => {
  await tenant.client.query('DELETE FROM core.outbox');
});

describe('reconcileTenant', () => {
  it('publishes pending events and marks them published', async () => {
    await seedPending(3);
    const publisher = new ControllablePublisher();

    const published = await reconciler(publisher).reconcileTenant(tenant.runtime);

    expect(published).toBe(3);
    expect(publisher.sent).toHaveLength(3);
    expect(publisher.sent.every((message) => message.type === 'record_event')).toBe(true);

    const rows = await outboxRows();
    expect(rows.map((row) => row.status)).toEqual(['published', 'published', 'published']);
  });

  it('carries the tenant identity onto every message', async () => {
    await seedPending(1);
    const publisher = new ControllablePublisher();

    await reconciler(publisher).reconcileTenant(tenant.runtime);

    // The queue is shared across every tenant, so a message that lost its organisation
    // would be handled against whichever tenant the worker happened to resolve.
    expect(publisher.sent[0]).toMatchObject({
      tenantId: tenant.runtime.tenantId,
      organisationId: tenant.runtime.organisationId,
    });
  });

  it('does not resend an already published event', async () => {
    await seedPending(2);
    const publisher = new ControllablePublisher();
    const subject = reconciler(publisher);

    await subject.reconcileTenant(tenant.runtime);
    const second = await subject.reconcileTenant(tenant.runtime);

    expect(second).toBe(0);
    expect(publisher.sent).toHaveLength(2);
  });

  it('backs a failed publish off instead of losing it or spinning on it', async () => {
    await seedPending(1);
    const publisher = new ControllablePublisher();
    publisher.failWith = new Error('queue unreachable');

    const published = await reconciler(publisher).reconcileTenant(tenant.runtime);

    expect(published).toBe(0);

    const [row] = await outboxRows();
    expect(row?.status).toBe('pending');
    expect(row?.attempts).toBe(1);
    expect(row?.last_error).toContain('queue unreachable');
    // Backed off, so an immediate re-sweep must not pick it up again.
    expect(row?.available_in_future).toBe(true);

    publisher.failWith = undefined as unknown as Error;
    const immediate = await reconciler(publisher).reconcileTenant(tenant.runtime);
    expect(immediate).toBe(0);
  });

  it('marks an unroutable event type failed rather than retrying it forever', async () => {
    await seedPending(1, 'invoice.issued');
    const publisher = new ControllablePublisher();

    const published = await reconciler(publisher).reconcileTenant(tenant.runtime);

    expect(published).toBe(0);
    expect(publisher.sent).toHaveLength(0);

    const [row] = await outboxRows();
    expect(row?.last_error).toContain('unroutable event type');
  });

  it('gives two concurrent sweeps disjoint work', async () => {
    await seedPending(4);

    // A holds its transaction open mid-publish; B sweeps the same tenant meanwhile.
    const holder = new ControllablePublisher();
    holder.block();
    const bystander = new ControllablePublisher();

    const first = reconciler(holder).reconcileTenant(tenant.runtime);
    await holder.firstPublishStarted;

    const secondCount = await reconciler(bystander).reconcileTenant(tenant.runtime);

    holder.release();
    const firstCount = await first;

    // SKIP LOCKED is what makes this 4 + 0 rather than 4 + 4.
    expect(secondCount).toBe(0);
    expect(bystander.sent).toHaveLength(0);
    expect(firstCount).toBe(4);

    const ids = holder.sent.map((message) => (message as { eventId: number }).eventId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('returns rows to pending when a sweep dies after publishing', async () => {
    await seedPending(2);

    // Publishing succeeds, then the connection dies before COMMIT — the crash window the
    // outbox exists to survive.
    const publisher = new ControllablePublisher();
    const subject = reconciler(publisher);
    const original = tenant.connections.connect.bind(tenant.connections);
    let killed = false;

    tenant.connections.connect = async (runtime) => {
      const client = await original(runtime);
      const query = client.query.bind(client);
      Object.assign(client, {
        query: (...args: unknown[]) => {
          if (!killed && args[0] === 'COMMIT') {
            killed = true;
            throw new Error('connection terminated');
          }
          return (query as (...a: unknown[]) => unknown)(...args);
        },
      });
      return client;
    };

    await expect(subject.reconcileTenant(tenant.runtime)).rejects.toThrow(
      'connection terminated',
    );
    tenant.connections.connect = original;

    // Published to SQS, but the database never recorded it. At-least-once by design:
    // the rows must still be here for the next sweep, never silently dropped.
    expect(publisher.sent).toHaveLength(2);
    const rows = await outboxRows();
    expect(rows.map((row) => row.status)).toEqual(['pending', 'pending']);

    const recovered = await reconciler(publisher).reconcileTenant(tenant.runtime);
    expect(recovered).toBe(2);
  });
});

/**
 * Each of these needs a process holding *no* pools, which is what separates the two
 * sweeps. A fresh manager provides that; `drain()` cannot, being a one-way shutdown.
 */
describe('sweeps', () => {
  let idle: TenantConnectionManager;

  beforeEach(() => {
    idle = freshConnections();
  });

  afterEach(async () => {
    await idle.drain();
  });

  it('fast sweep covers only tenants this process already holds a pool for', async () => {
    await seedPending(1);
    const publisher = new ControllablePublisher();
    const subject = reconciler(publisher, undefined, idle);

    // Nothing resident yet — the sweep that "costs nothing and wakes nobody" must
    // genuinely do nothing here.
    expect(idle.size).toBe(0);
    expect(await subject.fastSweep()).toBe(0);
    expect(publisher.sent).toHaveLength(0);

    // Touching the tenant is what makes it resident, exactly as traffic would.
    await idle.query(tenant.runtime, 'SELECT 1');
    expect(await subject.fastSweep()).toBe(1);
  });

  it('slow sweep reaches a registered tenant this process has never served', async () => {
    await seedPending(1);
    const publisher = new ControllablePublisher();
    const subject = reconciler(publisher, undefined, idle);

    // This is the sweep that accepts the Aurora wake cost so an idle tenant whose last
    // publish failed is still recovered.
    expect(idle.size).toBe(0);
    expect(await subject.slowSweep()).toBe(1);
    expect(publisher.sent).toHaveLength(1);
  });

  it('slow sweep ignores tenants that are not active', async () => {
    await seedPending(1);
    const publisher = new ControllablePublisher();
    const subject = reconciler(publisher, fakeControlPlane('provisioning'), idle);

    // A provisioning or suspended tenant has no business being connected to.
    expect(await subject.slowSweep()).toBe(0);
    expect(publisher.sent).toHaveLength(0);
  });

  it('one unreachable tenant does not abort the sweep for the others', async () => {
    await seedPending(1);
    const publisher = new ControllablePublisher();

    // Two entries: one pointing at a database that does not exist, one healthy. A sweep
    // that let the first throw would strand every tenant ordered behind it.
    const healthy = registryEntry();
    const mixed = {
      tenantRegistry: {
        listAll: () =>
          Promise.resolve([
            { ...healthy, database_name: 'does_not_exist', tenant_id: 'tnt_missing' },
            healthy,
          ]),
      },
    } as unknown as ControlPlane;

    expect(await reconciler(publisher, mixed, idle).slowSweep()).toBe(1);
  });
});
