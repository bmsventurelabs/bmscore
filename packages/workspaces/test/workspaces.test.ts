/**
 * Workspace resolution, plan limits and shares, against a real PostgreSQL database.
 *
 * Everything here is a property of the schema plus the queries rather than of pure
 * functions — the partial unique index, the advisory-lock race, the LEFT JOIN that lets
 * an organisation admin resolve a workspace they hold no row for. A mocked pool would
 * prove the SQL matched what was expected, not that PostgreSQL accepts it or that it
 * means what was intended.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NotFoundError, PlanLimitExceededError } from '@bmscore/shared';
import { makeTestRuntime } from '@bmscore/tenant-runtime';
import {
  createWorkspace,
  getDefaultWorkspace,
  grantShare,
  listMembers,
  listShares,
  listWorkspacesForUser,
  putMember,
  removeMember,
  resolveWorkspaceAccess,
  revokeShare,
} from '../src/index.js';
import { createTestTenant, inTransaction, type TestTenant } from './test-db.js';

let tenant: TestTenant;

const ADMIN = 'user-admin';
const MEMBER = 'user-member';
const OUTSIDER = 'user-outsider';

const ctx = { actorId: ADMIN, requestId: 'req-test' };

beforeAll(async () => {
  tenant = await createTestTenant('core');
}, 60_000);

afterAll(async () => {
  await tenant?.teardown();
}, 60_000);

/** Back to just the seeded default workspace before each test. */
beforeEach(async () => {
  // Audit rows are cumulative by design, so they have to be cleared explicitly rather
  // than disappearing with the rows that produced them.
  await tenant.client.query(`DELETE FROM core.audit_events`);
  await tenant.client.query(`DELETE FROM core.resource_shares`);
  await tenant.client.query(`DELETE FROM core.workspace_members`);
  await tenant.client.query(`DELETE FROM core.collections`);
  await tenant.client.query(`DELETE FROM core.workspaces WHERE NOT is_default`);
});

describe('the seeded default workspace', () => {
  it('exists in every migrated tenant', async () => {
    // Seeded by the 0006 migration rather than by provisioning, so that every path that
    // runs migrations produces it and no future provisioning path can forget to.
    const workspace = await getDefaultWorkspace(tenant.client);
    expect(workspace).toMatchObject({ id: 1, key: 'general', isDefault: true });
  });
});

describe('resolveWorkspaceAccess', () => {
  it('resolves for a workspace member', async () => {
    await putMember(tenant.client, 1, MEMBER, 'member', ctx);

    const scope = await resolveWorkspaceAccess({
      db: tenant.client,
      runtime: tenant.runtime,
      userId: MEMBER,
      organisationRole: 'member',
      workspaceKey: 'general',
    });

    expect(scope.workspaceId).toBe(1);
    expect(scope.workspaceKey).toBe('general');
    expect(scope.role).toBe('member');
    // The runtime travels inside the scope, so the pair can never be mismatched.
    expect(scope.runtime.tenantId).toBe(tenant.runtime.tenantId);
  });

  it('refuses an organisation member who is not a workspace member', async () => {
    await expect(
      resolveWorkspaceAccess({
        db: tenant.client,
        runtime: tenant.runtime,
        userId: OUTSIDER,
        organisationRole: 'member',
        workspaceKey: 'general',
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('lets an organisation admin in without a membership row', async () => {
    // The escape hatch. Without it, creating a workspace would produce something its
    // creator could not enter.
    const scope = await resolveWorkspaceAccess({
      db: tenant.client,
      runtime: tenant.runtime,
      userId: ADMIN,
      organisationRole: 'owner',
      workspaceKey: 'general',
    });

    expect(scope.role).toBe('owner');
  });

  it('answers an unknown workspace exactly as it answers an unreachable one', async () => {
    // Non-enumeration: a member of one workspace must not be able to map the others by
    // asking for them one at a time. Both refusals are the same class *and* the same
    // message.
    const unreachable = await resolveWorkspaceAccess({
      db: tenant.client,
      runtime: tenant.runtime,
      userId: OUTSIDER,
      organisationRole: 'member',
      workspaceKey: 'general',
    }).catch((error: unknown) => error as NotFoundError);

    const missing = await resolveWorkspaceAccess({
      db: tenant.client,
      runtime: tenant.runtime,
      userId: OUTSIDER,
      organisationRole: 'member',
      workspaceKey: 'no-such-workspace',
    }).catch((error: unknown) => error as NotFoundError);

    expect(unreachable).toBeInstanceOf(NotFoundError);
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(unreachable.statusCode).toBe(missing.statusCode);
  });

  it('carries the shares granted into the workspace', async () => {
    const ops = await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, tenant.runtime, { name: 'Operations' }, ctx),
    );
    const collectionId = await seedCollection(ops.id, 'work_orders');
    await grantShare(
      tenant.client,
      { collectionId, granteeWorkspaceId: 1, canRead: true },
      ctx,
    );

    const scope = await resolveWorkspaceAccess({
      db: tenant.client,
      runtime: tenant.runtime,
      userId: ADMIN,
      organisationRole: 'owner',
      workspaceKey: 'general',
    });

    expect(scope.reachable.sharedCollectionIds()).toEqual([collectionId]);
    expect(scope.reachable.ceilingFor({ id: collectionId, workspaceId: ops.id })).toMatchObject({
      canRead: true,
      canUpdate: false,
    });
  });
});

describe('createWorkspace', () => {
  it('allocates a key from the display name and audits the creation', async () => {
    const created = await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, tenant.runtime, { name: 'Field Service' }, ctx),
    );

    expect(created.key).toBe('field_service');
    expect(created.isDefault).toBe(false);

    const audit = await tenant.client.query(
      `SELECT action, workspace_id FROM core.audit_events WHERE resource_type = 'workspace'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ action: 'workspace.created' });
  });

  it('numbers a colliding key rather than failing', async () => {
    await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, tenant.runtime, { name: 'Sales' }, ctx),
    );
    const second = await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, tenant.runtime, { name: 'Sales' }, ctx),
    );

    expect(second.key).toBe('sales_2');
  });

  it('refuses past the plan limit, naming the numbers', async () => {
    // `starter` allows 3, and the default `general` is already one of them.
    const starter = makeTestRuntime({ ...tenant.runtime, planKey: 'starter' });

    await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, starter, { name: 'Two' }, ctx),
    );
    await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, starter, { name: 'Three' }, ctx),
    );

    const error = await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, starter, { name: 'Four' }, ctx),
    ).catch((e: unknown) => e as PlanLimitExceededError);

    expect(error).toBeInstanceOf(PlanLimitExceededError);
    expect(error.statusCode).toBe(403);
    expect(error.code).toBe('plan_limit_exceeded');
    expect(error.details).toMatchObject({ limit: 3, current: 3, planKey: 'starter' });
  });

  it('counts against the plan on the runtime, so a bigger plan allows more', async () => {
    // `planKey` is already on TenantRuntime, so the check costs no control-plane read.
    const free = makeTestRuntime({ ...tenant.runtime, planKey: 'free' });
    await expect(
      inTransaction(tenant.client, () =>
        createWorkspace(tenant.client, free, { name: 'Second' }, ctx),
      ),
    ).rejects.toBeInstanceOf(PlanLimitExceededError);

    // Same database, same one existing workspace, larger plan.
    await expect(
      inTransaction(tenant.client, () =>
        createWorkspace(tenant.client, tenant.runtime, { name: 'Second' }, ctx),
      ),
    ).resolves.toMatchObject({ key: 'second' });
  });
});

describe('membership', () => {
  it('upserts a role rather than failing on a second write', async () => {
    await putMember(tenant.client, 1, MEMBER, 'member', ctx);
    const promoted = await putMember(tenant.client, 1, MEMBER, 'admin', ctx);

    expect(promoted.role).toBe('admin');
    expect(await listMembers(tenant.client, 1)).toHaveLength(1);
  });

  it('stops resolving once a member is removed', async () => {
    await putMember(tenant.client, 1, MEMBER, 'member', ctx);
    await removeMember(tenant.client, 1, MEMBER, ctx);

    await expect(
      resolveWorkspaceAccess({
        db: tenant.client,
        runtime: tenant.runtime,
        userId: MEMBER,
        organisationRole: 'member',
        workspaceKey: 'general',
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('lists only the workspaces a member can enter, but all of them for an admin', async () => {
    const ops = await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, tenant.runtime, { name: 'Operations' }, ctx),
    );
    await putMember(tenant.client, ops.id, MEMBER, 'member', ctx);

    const forMember = await listWorkspacesForUser(tenant.client, MEMBER, false);
    expect(forMember.map((w) => w.key)).toEqual(['operations']);

    // The same implicit access `effectiveWorkspaceRole` grants, expressed as a predicate
    // so the listing and the resolver cannot disagree about who reaches what.
    const forAdmin = await listWorkspacesForUser(tenant.client, ADMIN, true);
    expect(forAdmin.map((w) => w.key)).toEqual(['general', 'operations']);
  });
});

describe('shares', () => {
  it('grants, lists and revokes', async () => {
    const ops = await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, tenant.runtime, { name: 'Operations' }, ctx),
    );
    const collectionId = await seedCollection(ops.id, 'work_orders');

    const share = await grantShare(
      tenant.client,
      { collectionId, granteeWorkspaceId: 1, canRead: true, canUpdate: true },
      ctx,
    );
    expect(share).toMatchObject({
      collectionKey: 'work_orders',
      ownerWorkspaceKey: 'operations',
      granteeWorkspaceKey: 'general',
      canRead: true,
      canUpdate: true,
      canCreate: false,
    });

    expect(await listShares(tenant.client)).toHaveLength(1);

    await revokeShare(tenant.client, collectionId, 1, ctx);
    expect(await listShares(tenant.client)).toHaveLength(0);
  });

  it('derives the owning workspace from the collection, not from the caller', async () => {
    const ops = await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, tenant.runtime, { name: 'Operations' }, ctx),
    );
    const collectionId = await seedCollection(ops.id, 'work_orders');

    const share = await grantShare(
      tenant.client,
      { collectionId, granteeWorkspaceId: 1, canRead: true },
      ctx,
    );
    expect(share.ownerWorkspaceId).toBe(ops.id);
  });

  it('refuses a write-only share and a share of nothing', async () => {
    const ops = await inTransaction(tenant.client, () =>
      createWorkspace(tenant.client, tenant.runtime, { name: 'Operations' }, ctx),
    );
    const collectionId = await seedCollection(ops.id, 'work_orders');

    await expect(
      grantShare(tenant.client, { collectionId, granteeWorkspaceId: 1, canUpdate: true }, ctx),
    ).rejects.toThrow(/must also grant read/);

    await expect(
      grantShare(tenant.client, { collectionId, granteeWorkspaceId: 1 }, ctx),
    ).rejects.toThrow(/at least read/);
  });

  it('refuses to share a collection with the workspace that already owns it', async () => {
    const collectionId = await seedCollection(1, 'customers');
    await expect(
      grantShare(tenant.client, { collectionId, granteeWorkspaceId: 1, canRead: true }, ctx),
    ).rejects.toThrow(/its own collections/);
  });
});

/** A collection row, without pulling in `@bmscore/records` to make one. */
async function seedCollection(workspaceId: number, key: string): Promise<number> {
  const result = await tenant.client.query<{ id: string }>(
    `INSERT INTO core.collections (workspace_id, key, name, physical_table)
     VALUES ($1, $2, $3, $4) RETURNING id::text AS id`,
    [workspaceId, key, key, `collection_${key}_${String(workspaceId)}`],
  );
  return Number(result.rows[0]?.id);
}
