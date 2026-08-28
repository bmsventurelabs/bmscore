/**
 * Notifications against a real PostgreSQL database.
 *
 * A mocked pool would prove the SQL was the string we meant to write. What actually
 * matters here is behaviour the database provides and only it can demonstrate:
 *
 *   1. **Deduplication is real.** The partial unique index is what makes delivery from
 *      an at-least-once queue idempotent. `ON CONFLICT DO NOTHING` against it is the
 *      whole mechanism, and testing it without Postgres tests nothing.
 *   2. **A read is filtered by recipient *and* by reachable workspace.** Somebody
 *      removed from a workspace must stop seeing its notifications, even though the
 *      rows are still addressed to them.
 *   3. **Organisation-level rows have no workspace and are always visible** to their
 *      recipient — including one who belongs to no workspace at all.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { boundQueryable, type Queryable } from '@bmscore/records';
import { createTestTenant, type TestTenant } from '../../records/test/test-db.js';
import { NotificationService } from '../src/notification-service.js';
import type { NewNotification } from '../src/types.js';

let tenant: TestTenant;
let db: Queryable;
const service = new NotificationService();

const ALICE = 'user-alice';
const BOB = 'user-bob';

function notification(overrides: Partial<NewNotification> = {}): NewNotification {
  return {
    workspaceId: tenant.scope.workspaceId,
    userId: ALICE,
    kind: 'approval.requested',
    title: 'Something needs a decision',
    ...overrides,
  };
}

beforeAll(async () => {
  tenant = await createTestTenant('inbox');
  db = boundQueryable(tenant.connections, tenant.runtime);
});

afterAll(async () => {
  await tenant.teardown();
});

beforeEach(async () => {
  await tenant.client.query('DELETE FROM core.notifications');
});

describe('deliver', () => {
  it('writes one row per recipient', async () => {
    const written = await service.deliver(db, [
      notification({ userId: ALICE }),
      notification({ userId: BOB }),
    ]);

    expect(written).toBe(2);
  });

  it('makes a repeated delivery a no-op when it carries a dedupe key', async () => {
    const first = await service.deliver(db, [notification({ dedupeKey: 'approval:7' })]);
    const second = await service.deliver(db, [notification({ dedupeKey: 'approval:7' })]);

    // The worker consumes from an at-least-once queue and the outbox reconciler
    // republishes, so this is the ordinary case rather than an edge one.
    expect(first).toBe(1);
    expect(second).toBe(0);
  });

  it('deduplicates per person, not globally', async () => {
    await service.deliver(db, [
      notification({ userId: ALICE, dedupeKey: 'approval:8' }),
      notification({ userId: BOB, dedupeKey: 'approval:8' }),
    ]);

    // One approval, two people who must each be told once.
    const rows = await tenant.client.query(`SELECT user_id FROM core.notifications`);
    expect(rows.rows).toHaveLength(2);
  });

  it('lets a keyless notification repeat', async () => {
    await service.deliver(db, [notification()]);
    await service.deliver(db, [notification()]);

    // A NULL does not collide in a unique index, which is exactly what a notification
    // with no natural identity wants.
    const rows = await tenant.client.query(`SELECT id FROM core.notifications`);
    expect(rows.rows).toHaveLength(2);
  });

  it('writes nothing, and does not throw, for an empty list', async () => {
    await expect(service.deliver(db, [])).resolves.toBe(0);
  });
});

describe('list and count', () => {
  it('shows only this person their own notifications', async () => {
    await service.deliver(db, [
      notification({ userId: ALICE, title: 'For Alice' }),
      notification({ userId: BOB, title: 'For Bob' }),
    ]);

    const page = await service.list(db, {
      userId: ALICE,
      reachableWorkspaceIds: [tenant.scope.workspaceId],
    });

    expect(page.notifications.map((row) => row.title)).toEqual(['For Alice']);
    expect(page.unread).toBe(1);
  });

  it('hides a workspace notification from somebody who can no longer reach it', async () => {
    await service.deliver(db, [notification({ userId: ALICE })]);

    // Addressed to Alice, and in a workspace she is no longer in. §1.11 puts this
    // predicate in application code, so it has to be carried on every read.
    const page = await service.list(db, { userId: ALICE, reachableWorkspaceIds: [] });

    expect(page.notifications).toHaveLength(0);
    expect(page.unread).toBe(0);
  });

  it('always shows organisation-level news, even with no workspaces at all', async () => {
    await service.deliver(db, [
      notification({ userId: ALICE, workspaceId: null, kind: 'member.joined', title: 'Sipho joined' }),
    ]);

    const page = await service.list(db, { userId: ALICE, reachableWorkspaceIds: [] });

    expect(page.notifications.map((row) => row.title)).toEqual(['Sipho joined']);
    expect(page.unread).toBe(1);
  });

  it('returns the newest first', async () => {
    await service.deliver(db, [notification({ title: 'First' })]);
    await service.deliver(db, [notification({ title: 'Second' })]);

    const page = await service.list(db, {
      userId: ALICE,
      reachableWorkspaceIds: [tenant.scope.workspaceId],
    });

    expect(page.notifications.map((row) => row.title)).toEqual(['Second', 'First']);
  });
});

describe('markRead', () => {
  it('marks one, and only for its owner', async () => {
    await service.deliver(db, [notification({ userId: BOB })]);
    const row = await tenant.client.query<{ id: string }>(
      `SELECT id::text AS id FROM core.notifications`,
    );
    const id = row.rows[0]!.id;

    // Alice guessing Bob's id gets nothing. The id is a bigint, so `user_id` in the
    // WHERE is the only thing between a caller and somebody else's bell.
    await expect(service.markRead(db, { userId: ALICE, notificationId: id })).resolves.toBe(0);
    await expect(service.markRead(db, { userId: BOB, notificationId: id })).resolves.toBe(1);
  });

  it('marks all of one person, leaving everybody else alone', async () => {
    await service.deliver(db, [
      notification({ userId: ALICE }),
      notification({ userId: ALICE, dedupeKey: 'a:2' }),
      notification({ userId: BOB }),
    ]);

    await expect(service.markRead(db, { userId: ALICE })).resolves.toBe(2);

    const bob = await service.unreadCount(db, {
      userId: BOB,
      reachableWorkspaceIds: [tenant.scope.workspaceId],
    });
    expect(bob).toBe(1);
  });

  it('ignores a non-numeric id rather than putting it in SQL', async () => {
    await expect(
      service.markRead(db, { userId: ALICE, notificationId: '1 OR 1=1' }),
    ).resolves.toBe(0);
  });
});
