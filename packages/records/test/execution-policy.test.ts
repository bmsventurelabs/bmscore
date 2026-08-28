/**
 * `TenantExecutionPolicy` against a real PostgreSQL database.
 *
 * The whole argument for this design is that a tenant's own database is a strict enough
 * coordination point that no distributed semaphore is needed — and that argument rests
 * on an advisory lock behaving the way advisory locks behave. A mocked pool would prove
 * nothing about it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlanLimitExceededError } from '@bmscore/shared';
import { assertExecutionCapacity, readExecutionUsage } from '../src/execution-policy.js';
import { boundQueryable } from '../src/transaction.js';
import { withTransaction } from '../src/transaction.js';
import { SchemaManager } from '../src/schema-manager.js';
import { MetadataCache } from '../src/metadata.js';
import { createTestTenant, type TestTenant } from './test-db.js';

let tenant: TestTenant;
const LIMITS = { concurrentAgentRuns: 2, concurrentWorkflowRuns: 3 };

beforeAll(async () => {
  tenant = await createTestTenant('exec');
  // Touch the schema manager so the tenant is fully migrated the way other suites leave it.
  void new SchemaManager({ connections: tenant.connections, metadata: new MetadataCache() });
});

afterAll(async () => {
  await tenant.teardown();
});

beforeEach(async () => {
  await tenant.client.query('DELETE FROM core.workflow_runs');
});

/** Inserts a run in the given status, bypassing the runner. */
async function seedRuns(count: number, status: string) {
  const workflow = await tenant.client.query<{ id: string }>(
    `INSERT INTO core.workflows (workspace_id, key, name)
     VALUES ($1, $2, 'Seeded')
     ON CONFLICT (workspace_id, key) DO UPDATE SET name = EXCLUDED.name
     RETURNING id::text AS id`,
    [tenant.scope.workspaceId, `seeded-${status}`],
  );
  const workflowId = workflow.rows[0]!.id;

  for (let index = 0; index < count; index += 1) {
    await tenant.client.query(
      `INSERT INTO core.workflow_runs (workflow_id, workflow_version, thread_id, status)
       VALUES ($1, 1, $2, $3)`,
      [workflowId, `t_${status}_${String(index)}_${String(Date.now())}`, status],
    );
  }
}

describe('assertExecutionCapacity', () => {
  it('allows a start below the limit', async () => {
    await seedRuns(2, 'running');

    await expect(
      withTransaction(tenant.connections, tenant.runtime, (client) =>
        assertExecutionCapacity(client, 'workflow runs', LIMITS, 'pro'),
      ),
    ).resolves.toBeUndefined();
  });

  it('refuses at the limit, with the numbers', async () => {
    await seedRuns(3, 'running');

    const error = await withTransaction(tenant.connections, tenant.runtime, (client) =>
      assertExecutionCapacity(client, 'workflow runs', LIMITS, 'pro').catch((e: unknown) => e),
    );

    expect(error).toBeInstanceOf(PlanLimitExceededError);
    // The numbers are what let a UI say "3 of 3 running" rather than shrug.
    expect((error as PlanLimitExceededError).details).toMatchObject({ limit: 3, current: 3 });
  });

  it('does not count a parked run against the limit', async () => {
    // A run waiting on an approval holds no worker — that is the point of checkpointing
    // it. Counting it would tell a tenant with three long approvals they are at capacity
    // while using none of it.
    await seedRuns(5, 'waiting');

    await expect(
      withTransaction(tenant.connections, tenant.runtime, (client) =>
        assertExecutionCapacity(client, 'workflow runs', LIMITS, 'pro'),
      ),
    ).resolves.toBeUndefined();
  });

  it('treats an unresolvable plan as unlimited rather than as zero', async () => {
    await seedRuns(50, 'running');

    // Refusing every run because a *limit* could not be read would take the tenant down
    // to enforce a cap that exists to stop them taking others down.
    await expect(
      withTransaction(tenant.connections, tenant.runtime, (client) =>
        assertExecutionCapacity(client, 'workflow runs', undefined, 'unknown'),
      ),
    ).resolves.toBeUndefined();
  });

  it('treats a zero or negative limit as unlimited', async () => {
    await seedRuns(10, 'running');

    await expect(
      withTransaction(tenant.connections, tenant.runtime, (client) =>
        assertExecutionCapacity(
          client,
          'workflow runs',
          { concurrentAgentRuns: 0, concurrentWorkflowRuns: 0 },
          'pro',
        ),
      ),
    ).resolves.toBeUndefined();
  });
});

describe('readExecutionUsage', () => {
  it('reports what is running against what is allowed', async () => {
    await seedRuns(2, 'running');

    const usage = await readExecutionUsage(
      boundQueryable(tenant.connections, tenant.runtime),
      LIMITS,
    );

    expect(usage.workflowRuns).toEqual({ running: 2, limit: 3 });
    expect(usage.agentRuns.limit).toBe(2);
  });
});
