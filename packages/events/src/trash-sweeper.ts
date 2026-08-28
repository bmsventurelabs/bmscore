/**
 * The purge sweep: what eventually makes a deletion real.
 *
 * Soft delete gives somebody their record back. This is the other half of that bargain
 * — without it, "delete" quietly becomes "hide forever", the tables only ever grow, and
 * a customer who asked for something to be gone is told it was and it was not.
 *
 * ## The retention window is fourteen days, and that number is not arbitrary
 *
 * `decisions.md` §2.12 sets Aurora backup retention and the S3 noncurrent-version window
 * to the same fourteen days, because rewinding records a fortnight while files only go
 * back a week restores a tenant to a state that never existed. The trash is the third
 * member of that set. A shorter window here would mean a record purged out of the trash
 * is still recoverable by a cluster restore — the expensive path being *more* forgiving
 * than the cheap one, which is exactly backwards.
 *
 * ## Why it purges records but not collections
 *
 * A record's purge is a `DELETE` inside one table. A collection's is `DROP TABLE`, and a
 * field's is `DROP COLUMN` — DDL, taking an ACCESS EXCLUSIVE lock, on a schedule nobody
 * chose, against a database somebody may be reading. `SchemaManager.purgeCollection` and
 * `purgeField` exist and are deliberately *not* called from here: dropping a customer's
 * table is an operator action with a person behind it, not something a timer does at
 * three in the morning. The tombstones stay until then, costing storage and nothing else.
 *
 * That is a real limitation rather than a temporary one, and it is written down here so
 * the next person does not "finish" it without deciding to.
 *
 * ## Failure is per tenant, and per collection
 *
 * One unreachable tenant must not stop the sweep for every other tenant — the same rule
 * `UsageAggregator` follows, for the same reason. One collection whose purge fails
 * likewise does not abort its tenant: a purge that runs late is a storage cost, and a
 * sweep that stops at the first error runs late for everybody behind it.
 */
import type { ControlPlane } from '@bmscore/control-plane';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import { toTenantRuntime, type TenantRuntime } from '@bmscore/tenant-runtime';
import type { Logger } from '@bmscore/shared';

/** Matches Aurora backup retention and the S3 noncurrent window. See §2.12. */
export const TRASH_RETENTION_DAYS = 14;

/**
 * What the sweeper needs from the records layer.
 *
 * An interface rather than importing `RecordEngine`, because `@bmscore/records` depends
 * on `@bmscore/events` for the outbox — taking the dependency the other way would close
 * the cycle. The worker owns both and hands one to the other.
 */
export interface TrashPurger {
  purgeDeletedRecords(
    scope: { runtime: TenantRuntime; workspaceId: number },
    collectionKey: string,
    cutoff: Date,
  ): Promise<number>;
}

/** Just enough of the metadata to know what to sweep. */
export interface SweepableCollections {
  listForSweep(runtime: TenantRuntime): Promise<{ workspaceId: number; collectionKey: string }[]>;
}

export interface TrashSweeperOptions {
  connections: TenantConnectionManager;
  controlPlane: ControlPlane;
  records: TrashPurger;
  collections: SweepableCollections;
  logger?: Logger;
  retentionDays?: number;
  intervalMs?: number;
}

/**
 * Six hours.
 *
 * The window is fourteen days, so nothing is gained by sweeping often — a record purged
 * six hours after it became eligible was eligible for fourteen days already. Rarely also
 * means rarely waking a paused Aurora cluster, which is the same reasoning that made
 * `UsageAggregator` hourly rather than continuous.
 */
const DEFAULT_INTERVAL_MS = 6 * 60 * 60_000;

export class TrashSweeper {
  private readonly intervalMs: number;
  private readonly retentionDays: number;
  private timer?: NodeJS.Timeout;

  constructor(private readonly deps: TrashSweeperOptions) {
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.retentionDays = deps.retentionDays ?? TRASH_RETENTION_DAYS;
  }

  start(): void {
    if (this.timer) return;

    this.timer = setInterval(() => {
      void this.sweep().catch((error: unknown) => {
        this.deps.logger?.error('trash sweep failed', { error });
      });
    }, this.intervalMs);

    // Never hold the process open on a sweep timer — ECS draining should not wait.
    this.timer.unref();
    this.deps.logger?.info('trash sweeper started', {
      interval_ms: this.intervalMs,
      retention_days: this.retentionDays,
    });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Purges every active tenant. Returns how many records went. */
  async sweep(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - this.retentionDays * 24 * 60 * 60_000);
    const entries = await this.deps.controlPlane.tenantRegistry.listAll();
    const active = entries.filter((entry) => entry.status === 'active');

    let purged = 0;
    for (const entry of active) {
      try {
        purged += await this.sweepTenant(toTenantRuntime(entry), cutoff);
      } catch (error) {
        this.deps.logger?.warn('trash sweep failed for tenant', {
          tenant_id: entry.tenant_id,
          organisation_id: entry.organisation_id,
          error,
        });
      }
    }

    if (purged > 0) {
      this.deps.logger?.info('trash swept', { purged, cutoff: cutoff.toISOString() });
    }
    return purged;
  }

  private async sweepTenant(runtime: TenantRuntime, cutoff: Date): Promise<number> {
    const targets = await this.deps.collections.listForSweep(runtime);

    let purged = 0;
    for (const target of targets) {
      try {
        const count = await this.deps.records.purgeDeletedRecords(
          { runtime, workspaceId: target.workspaceId },
          target.collectionKey,
          cutoff,
        );

        if (count > 0) {
          // Info, not debug: this is the one line that says a customer's data was
          // destroyed, and it is the only record of it outside the audit trail.
          this.deps.logger?.info('purged records past the retention window', {
            tenant_id: runtime.tenantId,
            workspace_id: target.workspaceId,
            collection_key: target.collectionKey,
            purged: count,
          });
        }
        purged += count;
      } catch (error) {
        this.deps.logger?.warn('purge failed for collection', {
          tenant_id: runtime.tenantId,
          collection_key: target.collectionKey,
          error,
        });
      }
    }

    return purged;
  }
}
