/**
 * Tests for the bounded pool cache required by plan.md §11, including the
 * launch-blocking rule that one tenant can never end up on another's connection
 * (line 2083).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import { TenantConnectionManager } from './tenant-connection-manager.js';
import { parseLocalSecretRef, type CredentialsProvider } from './credentials.js';

function runtime(id: string, overrides: Partial<TenantRuntime> = {}): TenantRuntime {
  return {
    tenantId: id,
    organisationId: id,
    clusterIdentifier: `bms-test-tnt-${id}`,
    writerEndpoint: `${id}.cluster.example`,
    databaseName: `tenant_${id}`,
    secretArn: `local://user_${id}:pw_${id}`,
    bucketName: `bms-test-tnt-${id}`,
    schemaVersion: 1,
    capacityPolicy: 'standard',
    awsRegion: 'af-south-1',
    status: 'active',
    ...overrides,
  };
}

const localCredentials: CredentialsProvider = {
  get: async (ref) => parseLocalSecretRef(ref),
  invalidate: () => {},
};

interface FakePool {
  config: pg.PoolConfig;
  ended: boolean;
  end: () => Promise<void>;
  query: ReturnType<typeof vi.fn>;
}

function harness(
  overrides: Partial<ConstructorParameters<typeof TenantConnectionManager>[0]> = {},
) {
  const created: FakePool[] = [];
  const manager = new TenantConnectionManager({
    credentialsProvider: localCredentials,
    createPool: (config) => {
      const pool: FakePool = {
        config,
        ended: false,
        end: async () => {
          pool.ended = true;
        },
        query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      };
      created.push(pool);
      return pool as unknown as pg.Pool;
    },
    ...overrides,
  });
  return { manager, created };
}

afterEach(() => vi.restoreAllMocks());

describe('TenantConnectionManager', () => {
  it('creates one pool per tenant and reuses it', async () => {
    const { manager, created } = harness();
    const a = await manager.getPool(runtime('tenant-a'));
    const again = await manager.getPool(runtime('tenant-a'));

    expect(a).toBe(again);
    expect(created).toHaveLength(1);
    await manager.drain();
  });

  it('never shares a pool between tenants, even on the same host', async () => {
    const { manager, created } = harness();
    const shared = 'shared.cluster.example';
    const a = await manager.getPool(runtime('tenant-a', { writerEndpoint: shared }));
    const b = await manager.getPool(runtime('tenant-b', { writerEndpoint: shared }));

    expect(a).not.toBe(b);
    expect(created).toHaveLength(2);
    expect(created[0]!.config.database).toBe('tenant_tenant-a');
    expect(created[1]!.config.database).toBe('tenant_tenant-b');
    // Each authenticated with its own credentials.
    expect(created[0]!.config.user).toBe('user_tenant-a');
    expect(created[1]!.config.user).toBe('user_tenant-b');
    await manager.drain();
  });

  it('applies the configured per-pool connection bound', async () => {
    const { manager, created } = harness({ maxConnectionsPerPool: 3 });
    await manager.getPool(runtime('tenant-a'));
    expect(created[0]!.config.max).toBe(3);
    await manager.drain();
  });

  it('evicts and closes the least recently used pool beyond the cache bound', async () => {
    const { manager, created } = harness({ maxCachedPools: 2 });
    await manager.getPool(runtime('tenant-a'));
    await manager.getPool(runtime('tenant-b'));
    await manager.getPool(runtime('tenant-c'));

    expect(manager.size).toBe(2);
    // tenant-a was the oldest; its pool must actually be closed so the connection is
    // released rather than merely dropped from the map.
    await vi.waitFor(() => expect(created[0]!.ended).toBe(true));
    await manager.drain();
  });

  it('shares a single in-flight creation between concurrent callers', async () => {
    const { manager, created } = harness();
    const [first, second] = await Promise.all([
      manager.getPool(runtime('tenant-a')),
      manager.getPool(runtime('tenant-a')),
    ]);

    expect(first).toBe(second);
    expect(created).toHaveLength(1);
    await manager.drain();
  });

  it('replaces the pool when the tenant secret reference changes', async () => {
    const { manager, created } = harness();
    await manager.getPool(runtime('tenant-a'));
    await manager.getPool(runtime('tenant-a', { secretArn: 'local://user_rotated:pw_new' }));

    expect(created).toHaveLength(2);
    expect(created[1]!.config.user).toBe('user_rotated');
    await manager.drain();
  });

  it('replaces the pool when the tenant moves to another cluster', async () => {
    const { manager, created } = harness();

    // A shared→dedicated upgrade keeps the *same* Secrets Manager secret — same
    // username, same password, new host — so the secret reference alone cannot notice
    // the move. Without the endpoint check the tenant would keep being served from its
    // old database on the shared cluster.
    await manager.getPool(runtime('tenant-a'));
    await manager.getPool(runtime('tenant-a', { writerEndpoint: 'dedicated.cluster.example' }));

    expect(created).toHaveLength(2);
    expect(created[1]!.config.host).toBe('dedicated.cluster.example');
    await manager.drain();
  });

  it('refuses a runtime that has not finished provisioning', async () => {
    const { manager } = harness();
    await expect(
      manager.getPool(runtime('tenant-a', { writerEndpoint: '', secretArn: '' })),
    ).rejects.toThrow(/not provisioned/);
    await manager.drain();
  });

  it('drains every pool on shutdown and refuses new work', async () => {
    const { manager, created } = harness();
    await manager.getPool(runtime('tenant-a'));
    await manager.getPool(runtime('tenant-b'));

    await manager.drain();

    expect(created.every((pool) => pool.ended)).toBe(true);
    expect(manager.size).toBe(0);
    await expect(manager.getPool(runtime('tenant-c'))).rejects.toThrow(/shutting down/);
  });

  it('parses an explicit port out of the writer endpoint', async () => {
    const { manager, created } = harness();
    await manager.getPool(runtime('tenant-a', { writerEndpoint: 'localhost:55432' }));
    expect(created[0]!.config.host).toBe('localhost');
    expect(created[0]!.config.port).toBe(55432);
    await manager.drain();
  });

  it('retries a query that fails with a transient error', async () => {
    const created: FakePool[] = [];
    let attempts = 0;
    const manager = new TenantConnectionManager({
      credentialsProvider: localCredentials,
      createPool: (config) => {
        const pool: FakePool = {
          config,
          ended: false,
          end: async () => {
            pool.ended = true;
          },
          query: vi.fn(async () => {
            attempts += 1;
            if (attempts === 1) {
              // Aurora resuming from zero ACUs — the case that makes retry necessary.
              throw Object.assign(new Error('cannot connect now'), { code: '57P03' });
            }
            return { rows: [{ ok: 1 }], rowCount: 1 };
          }),
        };
        created.push(pool);
        return pool as unknown as pg.Pool;
      },
    });

    const result = await manager.query(runtime('tenant-a'), 'SELECT 1');
    expect(attempts).toBe(2);
    expect(result.rows).toEqual([{ ok: 1 }]);
    await manager.drain();
  });

  it('recovers from a rotated password by dropping both caches', async () => {
    // Secrets Manager rotated the tenant's password while this pool was open. Every
    // connection in it now authenticates with the old one, and the cached credentials
    // are stale too — so retrying against either would fail forever. Recovery means
    // discarding both and rebuilding.
    let password = 'old';
    const invalidated: string[] = [];
    const rotating: CredentialsProvider = {
      get: (ref) => Promise.resolve({ ...parseLocalSecretRef(ref), password }),
      invalidate: (ref) => {
        invalidated.push(ref);
        // What a real provider does on invalidate: the next `get` re-reads the secret.
        password = 'rotated';
      },
    };

    const created: FakePool[] = [];
    const manager = new TenantConnectionManager({
      credentialsProvider: rotating,
      createPool: (config) => {
        const pool: FakePool = {
          config,
          ended: false,
          end: async () => {
            pool.ended = true;
          },
          query: vi.fn(async () => {
            if (config.password === 'old') {
              throw Object.assign(new Error('password authentication failed'), { code: '28P01' });
            }
            return { rows: [{ ok: 1 }], rowCount: 1 };
          }),
        };
        created.push(pool);
        return pool as unknown as pg.Pool;
      },
    });

    const result = await manager.query(runtime('tenant-a'), 'SELECT 1');

    expect(result.rows).toEqual([{ ok: 1 }]);
    expect(invalidated).toEqual(['local://user_tenant-a:pw_tenant-a']);
    // A second pool, built with the new password — not the first one reused.
    expect(created).toHaveLength(2);
    expect(created[1]!.config.password).toBe('rotated');
    await manager.drain();
  });

  it('gives up after the retry budget rather than hanging on a dead cluster', async () => {
    let attempts = 0;
    const created: FakePool[] = [];
    const manager = new TenantConnectionManager({
      credentialsProvider: localCredentials,
      createPool: (config) => {
        const pool: FakePool = {
          config,
          ended: false,
          end: async () => {
            pool.ended = true;
          },
          query: vi.fn(async () => {
            attempts += 1;
            // A cluster that never comes back — deleted, or a security group change.
            throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
          }),
        };
        created.push(pool);
        return pool as unknown as pg.Pool;
      },
    });

    await expect(manager.query(runtime('tenant-a'), 'SELECT 1')).rejects.toThrow(/refused/);
    // Bounded: a request must fail rather than retry until the ALB times it out.
    expect(attempts).toBe(3);
    await manager.drain();
  });

  it('recovers after a failed pool creation instead of wedging on it', async () => {
    // Secrets Manager was briefly unreachable when this tenant was first touched. The
    // in-flight creation promise must not be left cached — if it were, every later
    // request for this tenant would await the same rejected promise and the tenant would
    // stay broken until the task restarted.
    let failNext = true;
    const flaky: CredentialsProvider = {
      get: (ref) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error('SecretsManager: rate exceeded'));
        }
        return Promise.resolve(parseLocalSecretRef(ref));
      },
      invalidate: () => {},
    };

    const { manager } = harness({ credentialsProvider: flaky });

    await expect(manager.getPool(runtime('tenant-a'))).rejects.toThrow(/rate exceeded/);
    // The very next attempt must be able to succeed.
    await expect(manager.getPool(runtime('tenant-a'))).resolves.toBeDefined();
    await manager.drain();
  });

  it('does not retry a deterministic failure', async () => {
    const created: FakePool[] = [];
    let attempts = 0;
    const manager = new TenantConnectionManager({
      credentialsProvider: localCredentials,
      createPool: (config) => {
        const pool: FakePool = {
          config,
          ended: false,
          end: async () => {
            pool.ended = true;
          },
          query: vi.fn(async () => {
            attempts += 1;
            throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
          }),
        };
        created.push(pool);
        return pool as unknown as pg.Pool;
      },
    });

    await expect(manager.query(runtime('tenant-a'), 'SELECT 1')).rejects.toThrow(/relation/);
    expect(attempts).toBe(1);
    await manager.drain();
  });
});

describe('parseLocalSecretRef', () => {
  it('round-trips a local credential reference', () => {
    expect(parseLocalSecretRef('local://bmscore_app:s3cr3t')).toEqual({
      username: 'bmscore_app',
      password: 's3cr3t',
    });
  });

  it('rejects a malformed reference', () => {
    expect(() => parseLocalSecretRef('local://nopassword')).toThrow(/Invalid local secret/);
  });
});
