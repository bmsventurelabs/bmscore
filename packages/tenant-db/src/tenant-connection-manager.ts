/**
 * TenantConnectionManager (plan.md §11, lines 489-529).
 *
 * One `pg.Pool` per tenant, held in a bounded LRU/TTL cache rather than a permanent
 * pool per tenant (line 499). The platform is designed for many thousands of tenants
 * against a fixed ECS task count, so permanent pools would exhaust both process file
 * descriptors and Aurora connection limits long before traffic justified it.
 *
 * Sizing constants here are deliberately env-driven placeholders. plan.md line 529:
 * "Do not invent final pool sizes. Establish them through load testing." — that
 * tuning belongs to Phase 6.
 */
import pg from 'pg';
import { LRUCache } from 'lru-cache';
import {
  ServiceUnavailableError,
  isTransientConnectionError,
  numberEnv,
  retry,
  type Logger,
} from '@bmscore/shared';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import { SecretsManagerCredentialsProvider, type CredentialsProvider } from './credentials.js';

const { Pool } = pg;

export interface TenantConnectionManagerOptions {
  credentialsProvider?: CredentialsProvider;
  logger?: Logger;
  /** Max concurrent connections in any single tenant's pool. */
  maxConnectionsPerPool?: number;
  /** Max tenant pools resident in one process — the bound in "bounded pool cache". */
  maxCachedPools?: number;
  /** Evict a pool this long after its last use. */
  idleTtlMs?: number;
  /** Close an individual idle connection after this long, so Aurora can scale down. */
  idleConnectionTimeoutMs?: number;
  connectionTimeoutMs?: number;
  statementTimeoutMs?: number;
  /** Overridable for tests. */
  createPool?: (config: pg.PoolConfig) => pg.Pool;
  ssl?: pg.PoolConfig['ssl'];
}

interface CachedPool {
  pool: pg.Pool;
  secretRef: string;
  /**
   * The endpoint this pool's connections actually point at.
   *
   * Checked alongside `secretRef` because a tenant can move between clusters — a shared
   * plan upgrading to a dedicated one keeps the *same* Secrets Manager secret, so the
   * secret ARN alone would not notice that every connection in this pool is now aimed at
   * the tenant's old database on the shared cluster.
   */
  endpoint: string;
  /**
   * The runtime this pool was built from.
   *
   * Held so `residentRuntimes()` can hand a caller everything it needs to query the
   * tenant without a control-plane round trip. It is a snapshot, but no more stale than
   * the pool beside it — both were built from the same registry read, and a rotated
   * secret evicts the entry above.
   */
  runtime: TenantRuntime;
}

export class TenantConnectionManager {
  private readonly credentials: CredentialsProvider;
  private readonly logger?: Logger;
  private readonly cache: LRUCache<string, CachedPool>;
  private readonly options: Required<
    Pick<
      TenantConnectionManagerOptions,
      | 'maxConnectionsPerPool'
      | 'idleConnectionTimeoutMs'
      | 'connectionTimeoutMs'
      | 'statementTimeoutMs'
    >
  >;
  private readonly createPool: (config: pg.PoolConfig) => pg.Pool;
  private readonly ssl: pg.PoolConfig['ssl'];
  /** In-flight pool creations, so concurrent requests for a cold tenant share one. */
  private readonly pending = new Map<string, Promise<pg.Pool>>();
  private closed = false;

  constructor(options: TenantConnectionManagerOptions = {}) {
    this.credentials = options.credentialsProvider ?? new SecretsManagerCredentialsProvider();
    this.logger = options.logger;
    this.createPool = options.createPool ?? ((config) => new Pool(config));
    this.ssl = options.ssl;

    this.options = {
      maxConnectionsPerPool:
        options.maxConnectionsPerPool ?? numberEnv('TENANT_POOL_MAX_CONNECTIONS', 5),
      idleConnectionTimeoutMs:
        options.idleConnectionTimeoutMs ?? numberEnv('TENANT_POOL_IDLE_TIMEOUT_MS', 10_000),
      connectionTimeoutMs:
        options.connectionTimeoutMs ?? numberEnv('TENANT_POOL_CONNECTION_TIMEOUT_MS', 10_000),
      statementTimeoutMs:
        options.statementTimeoutMs ?? numberEnv('TENANT_POOL_STATEMENT_TIMEOUT_MS', 30_000),
    };

    this.cache = new LRUCache<string, CachedPool>({
      max: options.maxCachedPools ?? numberEnv('TENANT_POOL_MAX_CACHED', 100),
      ttl: options.idleTtlMs ?? numberEnv('TENANT_POOL_IDLE_TTL_MS', 300_000),
      updateAgeOnGet: true,
      // Draining on eviction is what lets an `economy` tenant's Aurora instance reach
      // zero ACUs — plan.md line 467 requires idle connections to actually close.
      dispose: (value, key) => {
        void value.pool.end().catch((error: unknown) => {
          this.logger?.warn('failed to close evicted tenant pool', { tenant_id: key, error });
        });
      },
    });
  }

  /**
   * Returns the pool for this tenant, creating it on first use.
   *
   * Keyed by tenant id, never by endpoint — two tenants must never share a pool even
   * if they somehow resolved to the same host (plan.md line 525, "tenant pool
   * isolation"), and the key must change if a tenant is ever moved to a new cluster.
   */
  /**
   * Pool sizing was load tested in Phase 6 Stage B and left alone — with one caveat that
   * matters more than the numbers (`docs/load-test-results.md`).
   *
   * Under 200 concurrent virtual users the shared cluster peaked at **13 connections**,
   * against a default of 5 per tenant per process. Comfortable, and no reason to change.
   *
   * The caveat: that run used **two** tenants, and pools are per *tenant*, not per
   * cluster. Twenty active tenants across an API task and a worker is 200 connections
   * worst case, and Aurora Serverless v2's `max_connections` scales with ACU — so a
   * shared cluster idling at 0.5 ACU has a low ceiling precisely when many trial tenants
   * might wake at once. Lazy opening and idle eviction make that an upper bound rather
   * than a prediction, but it is untested, because two tenants cannot test it.
   *
   * Raise these only alongside a many-tenant test. Raising them now would increase the
   * worst case against a limit nobody has measured.
   */
  async getPool(runtime: TenantRuntime): Promise<pg.Pool> {
    if (this.closed) {
      throw new ServiceUnavailableError('Connection manager is shutting down');
    }
    if (!runtime.writerEndpoint || !runtime.secretArn) {
      throw new Error(
        `Tenant ${runtime.tenantId} has no writer endpoint or secret reference; it is not provisioned`,
      );
    }

    const key = runtime.tenantId;
    const cached = this.cache.get(key);
    if (cached) {
      // A rotated secret reference invalidates the pool: its connections authenticated
      // with the old credentials. So does a changed endpoint — the pool's connections
      // are open against a host this tenant no longer lives on.
      if (cached.secretRef === runtime.secretArn && cached.endpoint === runtime.writerEndpoint) {
        return cached.pool;
      }
      this.cache.delete(key);
    }

    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const creation = this.createTenantPool(runtime)
      .then((pool) => {
        this.cache.set(key, {
          pool,
          secretRef: runtime.secretArn,
          endpoint: runtime.writerEndpoint,
          runtime,
        });
        return pool;
      })
      .finally(() => {
        this.pending.delete(key);
      });

    this.pending.set(key, creation);
    return creation;
  }

  /**
   * Runs a query against the tenant's database with transient-failure retry.
   *
   * The retry matters more here than in a typical service: an `economy` tenant's
   * Aurora instance may be paused at zero ACUs, and the first connection after that
   * legitimately fails with `cannot_connect_now` while the instance resumes.
   */
  async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    runtime: TenantRuntime,
    text: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<R>> {
    return retry(
      async () => {
        const pool = await this.getPool(runtime);
        try {
          return await pool.query<R>(text, values as unknown[] | undefined);
        } catch (error) {
          if (isAuthenticationError(error)) {
            // Credentials rotated under us — drop both caches and let retry re-fetch.
            this.credentials.invalidate(runtime.secretArn);
            this.cache.delete(runtime.tenantId);
          }
          throw error;
        }
      },
      {
        attempts: 3,
        baseDelayMs: 250,
        maxDelayMs: 4_000,
        isRetryable: (error) => isTransientConnectionError(error) || isAuthenticationError(error),
        onRetry: (error, attempt, delayMs) => {
          this.logger?.warn('retrying tenant query after transient failure', {
            tenant_id: runtime.tenantId,
            organisation_id: runtime.organisationId,
            attempt,
            delay_ms: delayMs,
            error,
          });
        },
      },
    );
  }

  /** Checks out a client for multi-statement work. Callers must `release()`. */
  async connect(runtime: TenantRuntime): Promise<pg.PoolClient> {
    const pool = await this.getPool(runtime);
    return pool.connect();
  }

  private async createTenantPool(runtime: TenantRuntime): Promise<pg.Pool> {
    const credentials = await this.credentials.get(runtime.secretArn);
    const [host, portPart] = splitEndpoint(runtime.writerEndpoint);

    this.logger?.debug('opening tenant pool', {
      tenant_id: runtime.tenantId,
      organisation_id: runtime.organisationId,
      cluster_identifier: runtime.clusterIdentifier,
    });

    return this.createPool({
      host,
      port: portPart ?? credentials.port ?? 5432,
      database: runtime.databaseName,
      user: credentials.username,
      password: credentials.password,
      max: this.options.maxConnectionsPerPool,
      idleTimeoutMillis: this.options.idleConnectionTimeoutMs,
      connectionTimeoutMillis: this.options.connectionTimeoutMs,
      statement_timeout: this.options.statementTimeoutMs,
      // `allowExitOnIdle` lets a worker process exit cleanly once its pools go idle.
      allowExitOnIdle: true,
      ssl: this.ssl,
      application_name: `bmscore-${runtime.tenantId}`,
    });
  }

  /**
   * The tenants this process currently holds an open pool for.
   *
   * This is the platform's cheapest "recently active" signal, and it exists already:
   * the bounded LRU cache is populated by real traffic and evicted by idleness, so its
   * contents are exactly the tenants worth sweeping often. plan.md lines 964-966 warn
   * against continuously waking every scale-to-zero tenant for outbox reconciliation —
   * iterating this set costs nothing and wakes nobody, because every tenant in it is
   * already awake.
   *
   * A snapshot, not a live view: the caller is about to do async work, and iterating
   * the cache directly while it evicts would be a bug waiting to happen.
   */
  residentRuntimes(): TenantRuntime[] {
    return [...this.cache.values()].map((entry) => entry.runtime);
  }

  /** Number of tenant pools currently resident — used by tests and health output. */
  get size(): number {
    return this.cache.size;
  }

  /**
   * Graceful shutdown (plan.md line 523). ECS sends SIGTERM and waits before SIGKILL;
   * closing pools here lets in-flight queries finish instead of being severed.
   */
  async drain(): Promise<void> {
    this.closed = true;
    const pools = [...this.cache.values()].map((entry) => entry.pool);
    this.cache.clear();

    const results = await Promise.allSettled(pools.map((pool) => pool.end()));
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger?.warn('error closing tenant pool during drain', { error: result.reason });
      }
    }
  }
}

function splitEndpoint(endpoint: string): [string, number | undefined] {
  const separator = endpoint.lastIndexOf(':');
  if (separator === -1) return [endpoint, undefined];

  const port = Number(endpoint.slice(separator + 1));
  if (!Number.isInteger(port)) return [endpoint, undefined];
  return [endpoint.slice(0, separator), port];
}

/** Postgres invalid_password / invalid_authorization_specification. */
function isAuthenticationError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '28P01' || code === '28000';
}
