/**
 * Tenant usage metering (plan.md §49, lines 1887-1934).
 *
 * "Track usage from day one even though billing is out of scope." Phases 3 and 4 filled
 * the source tables — `core.agent_runs` carries per-run token counts, `core.workflow_runs`
 * carries runs, `core.audit_events` carries every record mutation — and nothing rolled
 * them up. This is that rollup.
 *
 * ## Why a full recompute rather than incremental counters
 *
 * Each sweep re-reads the whole of today from the tenant's own tables and overwrites the
 * daily row. That is more reading than an `ADD`-style increment would do, and it is
 * chosen anyway: an incremental counter needs a durable "aggregated up to here"
 * watermark, and a watermark that is wrong — because a sweep overlapped, or crashed
 * between the read and the write, or ran twice — produces a number nobody can audit
 * after the fact. Recomputing is idempotent by construction, which is the same trade the
 * outbox and the approval upserts already make.
 *
 * ## Why the interval is coarse
 *
 * Reading a tenant's usage means connecting to that tenant's database, which wakes a
 * paused Aurora cluster (§10's economy policy exists to let those sleep). Unlike
 * `OutboxReconciler` there is no "resident tenants only" fast path worth having, because
 * a tenant with no traffic has no usage worth re-reading. So this runs rarely, and the
 * interval is a placeholder pending Phase 6 load testing, exactly like the ACU ranges and
 * pool sizes. Nothing about correctness depends on it: a slower sweep means a staler
 * dashboard, not a lost number.
 */
import type { ControlPlane, TenantUsageDaily } from '@bmscore/control-plane';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import { toTenantRuntime, type TenantRuntime } from '@bmscore/tenant-runtime';
import type { Logger } from '@bmscore/shared';

export interface UsageAggregatorOptions {
  connections: TenantConnectionManager;
  controlPlane: ControlPlane;
  logger?: Logger;
  /** Placeholder pending Phase 6 load testing — see the file comment. */
  intervalMs?: number;
}

const DEFAULT_INTERVAL_MS = 60 * 60_000;

/** The record mutations §49 counts as a "write". */
const RECORD_MUTATIONS = ['record.created', 'record.updated', 'record.deleted'];

export class UsageAggregator {
  private readonly intervalMs: number;
  private timer?: NodeJS.Timeout;

  constructor(private readonly deps: UsageAggregatorOptions) {
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  start(): void {
    if (this.timer) return;

    this.timer = setInterval(() => {
      void this.sweep().catch((error: unknown) => {
        this.deps.logger?.error('usage sweep failed', { error });
      });
    }, this.intervalMs);

    // Never hold the process open on a sweep timer — ECS draining should not wait.
    this.timer.unref();
    this.deps.logger?.info('usage aggregator started', { interval_ms: this.intervalMs });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Aggregates every active tenant. Returns how many were written. */
  async sweep(now: Date = new Date()): Promise<number> {
    const entries = await this.deps.controlPlane.tenantRegistry.listAll();
    const active = entries.filter((entry) => entry.status === 'active');

    let written = 0;
    for (const entry of active) {
      try {
        await this.aggregateTenant(toTenantRuntime(entry), now);
        written += 1;
      } catch (error) {
        // One unreachable tenant must not abort the sweep for every other tenant.
        this.deps.logger?.warn('usage aggregation failed for tenant', {
          tenant_id: entry.tenant_id,
          organisation_id: entry.organisation_id,
          error,
        });
      }
    }

    if (written > 0) this.deps.logger?.info('usage aggregated', { tenants: written });
    return written;
  }

  /** Recomputes one tenant's totals for the UTC day containing `now`, and stores them. */
  async aggregateTenant(runtime: TenantRuntime, now: Date = new Date()): Promise<TenantUsageDaily> {
    const usageDate = utcDate(now);
    const since = `${usageDate}T00:00:00.000Z`;

    const [agentRuns, workflowRuns, recordsWritten, storage] = await Promise.all([
      this.deps.connections.query<{ runs: string; input_tokens: string; output_tokens: string }>(
        runtime,
        `SELECT count(*)::text                        AS runs,
                COALESCE(sum(input_tokens), 0)::text  AS input_tokens,
                COALESCE(sum(output_tokens), 0)::text AS output_tokens
           FROM core.agent_runs
          WHERE started_at >= $1`,
        [since],
      ),
      this.deps.connections.query<{ runs: string }>(
        runtime,
        `SELECT count(*)::text AS runs FROM core.workflow_runs WHERE started_at >= $1`,
        [since],
      ),
      this.deps.connections.query<{ writes: string }>(
        runtime,
        `SELECT count(*)::text AS writes
           FROM core.audit_events
          WHERE created_at >= $1 AND action = ANY($2::text[])`,
        [since, RECORD_MUTATIONS],
      ),
      // Storage is a gauge, not a daily delta: what the tenant is holding right now.
      // `pending` rows are presigned uploads that may never arrive, so they do not count.
      this.deps.connections.query<{ bytes: string }>(
        runtime,
        `SELECT COALESCE(sum(size_bytes), 0)::text AS bytes
           FROM core.file_objects
          WHERE status = 'uploaded'`,
      ),
    ]);

    const entry: TenantUsageDaily = {
      organisation_id: runtime.organisationId,
      usage_date: usageDate,
      agent_runs: count(agentRuns.rows[0]?.runs),
      workflow_runs: count(workflowRuns.rows[0]?.runs),
      records_written: count(recordsWritten.rows[0]?.writes),
      storage_bytes: count(storage.rows[0]?.bytes),
      input_tokens: count(agentRuns.rows[0]?.input_tokens),
      output_tokens: count(agentRuns.rows[0]?.output_tokens),
      updated_at: now.toISOString(),
    };

    await this.deps.controlPlane.tenantUsageDaily.upsert(entry);
    return entry;
  }
}

/** `YYYY-MM-DD` in UTC — the partition the usage table is keyed by. */
export function utcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * PostgreSQL returns `count`/`sum` as strings, because both can exceed a JS safe
 * integer. These aggregates cannot in practice, but the cast still has to be explicit.
 */
function count(raw: string | undefined): number {
  const value = Number(raw ?? '0');
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
