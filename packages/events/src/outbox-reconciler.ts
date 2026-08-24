/**
 * Outbox recovery (plan.md §22, lines 942-970).
 *
 * A publish that failed after its transaction committed leaves a `pending` row behind.
 * This finds those rows and publishes them, which is what makes the outbox a guarantee
 * rather than an optimisation.
 *
 * The hard constraint is lines 964-966: **do not continuously wake every scale-to-zero
 * Aurora tenant.** A naive reconciler that scans all tenants every minute would hold the
 * entire estate at its minimum capacity forever, and the economy capacity policy — whose
 * whole point is `min ACU = 0` — would never pay off. So there are two sweeps:
 *
 *   fast  — only tenants this process already holds an open pool for. Costs nothing and
 *           wakes nobody: every tenant in that set is awake by definition, because
 *           traffic is what put it there.
 *   slow  — every registered tenant, accepting the wake cost, so a tenant whose last
 *           request failed to publish and then went idle is still recovered.
 *
 * Both intervals are placeholders pending Phase 6 load testing, in the same spirit as
 * the pool sizes in §11 and the ACU ranges in §10. Correctness does not depend on them:
 * a slower sweep delays recovery, it does not lose events.
 */
import type { ControlPlane } from '@bmscore/control-plane';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import { toTenantRuntime, type TenantRuntime } from '@bmscore/tenant-runtime';
import type { Logger } from '@bmscore/shared';
import { claimPendingEvents, markFailed, markPublished } from './outbox.js';
import type { EventPublisher } from './event-publisher.js';
import type { QueueMessage, RecordEventPayload, RecordEventType } from './types.js';

export interface OutboxReconcilerOptions {
  connections: TenantConnectionManager;
  controlPlane: ControlPlane;
  publisher: EventPublisher;
  logger?: Logger;
  /** Sweep of tenants with an open pool. Placeholder — see the file comment. */
  fastIntervalMs?: number;
  /** Sweep of every registered tenant. Placeholder — see the file comment. */
  slowIntervalMs?: number;
  /** Rows per tenant per sweep, so one tenant's backlog cannot starve the others. */
  batchSize?: number;
}

const DEFAULT_FAST_INTERVAL_MS = 45_000;
const DEFAULT_SLOW_INTERVAL_MS = 20 * 60_000;
const DEFAULT_BATCH_SIZE = 100;

export class OutboxReconciler {
  private readonly options: Required<
    Pick<OutboxReconcilerOptions, 'fastIntervalMs' | 'slowIntervalMs' | 'batchSize'>
  >;
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(private readonly deps: OutboxReconcilerOptions) {
    this.options = {
      fastIntervalMs: deps.fastIntervalMs ?? DEFAULT_FAST_INTERVAL_MS,
      slowIntervalMs: deps.slowIntervalMs ?? DEFAULT_SLOW_INTERVAL_MS,
      batchSize: deps.batchSize ?? DEFAULT_BATCH_SIZE,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    const schedule = (fn: () => Promise<number>, intervalMs: number) => {
      const timer = setInterval(() => {
        void fn.call(this).catch((error: unknown) => {
          this.deps.logger?.error('outbox sweep failed', { error });
        });
      }, intervalMs);
      // Never hold the process open on a sweep timer — ECS draining should not wait.
      timer.unref();
      this.timers.push(timer);
    };

    schedule(this.fastSweep, this.options.fastIntervalMs);
    schedule(this.slowSweep, this.options.slowIntervalMs);

    this.deps.logger?.info('outbox reconciler started', {
      fast_interval_ms: this.options.fastIntervalMs,
      slow_interval_ms: this.options.slowIntervalMs,
    });
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.running = false;
  }

  /** Tenants with a pool already open in this process. */
  async fastSweep(): Promise<number> {
    return this.sweep(this.deps.connections.residentRuntimes(), 'fast');
  }

  /**
   * Every registered tenant, including ones this process has never served.
   *
   * This is the sweep that can wake a paused Aurora cluster, which is why it runs
   * rarely.
   */
  async slowSweep(): Promise<number> {
    const entries = await this.deps.controlPlane.tenantRegistry.listAll();
    const runtimes = entries
      .filter((entry) => entry.status === 'active')
      .map((entry) => toTenantRuntime(entry));
    return this.sweep(runtimes, 'slow');
  }

  private async sweep(runtimes: readonly TenantRuntime[], kind: 'fast' | 'slow'): Promise<number> {
    let published = 0;

    for (const runtime of runtimes) {
      try {
        published += await this.reconcileTenant(runtime);
      } catch (error) {
        // One unreachable tenant must not abort the sweep for every other tenant.
        this.deps.logger?.warn('outbox reconciliation failed for tenant', {
          tenant_id: runtime.tenantId,
          sweep: kind,
          error,
        });
      }
    }

    if (published > 0) {
      this.deps.logger?.info('outbox reconciled', { sweep: kind, published });
    }
    return published;
  }

  /**
   * Publishes one tenant's pending events.
   *
   * The claim, the publish and the status update all happen inside one transaction so
   * `FOR UPDATE SKIP LOCKED` actually holds its rows for the duration — releasing the
   * lock before publishing would let a second worker claim the same rows and send them
   * twice. SQS deduplication would absorb that, but only within its five-minute window,
   * and relying on it would make correctness depend on timing.
   */
  async reconcileTenant(runtime: TenantRuntime): Promise<number> {
    const client = await this.deps.connections.connect(runtime);
    const publishedIds: number[] = [];

    try {
      await client.query('BEGIN');
      const events = await claimPendingEvents(client, this.options.batchSize);

      for (const event of events) {
        const message = toQueueMessage(runtime, event.id, event.eventType, event.payload);
        if (!message) {
          // An event type nothing knows how to route would otherwise be retried forever.
          await markFailed(client, event.id, `unroutable event type: ${event.eventType}`);
          continue;
        }

        try {
          await this.deps.publisher.publish(message);
          publishedIds.push(event.id);
        } catch (error) {
          await markFailed(client, event.id, describeError(error));
        }
      }

      await markPublished(client, publishedIds);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    return publishedIds.length;
  }
}

const RECORD_EVENT_TYPES = new Set<string>(['record.created', 'record.updated', 'record.deleted']);

/**
 * Projects an outbox row onto a queue message.
 *
 * Returns undefined for an event type this build cannot route. `core.outbox.event_type`
 * has no CHECK constraint, so a newer writer — or a rolled-back deployment — can leave a
 * row here that this worker does not understand.
 */
export function toQueueMessage(
  runtime: TenantRuntime,
  eventId: number,
  eventType: string,
  payload: unknown,
): QueueMessage | undefined {
  if (!RECORD_EVENT_TYPES.has(eventType)) return undefined;

  return {
    type: 'record_event',
    tenantId: runtime.tenantId,
    organisationId: runtime.organisationId,
    eventId,
    eventType: eventType as RecordEventType,
    payload: payload as RecordEventPayload,
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
