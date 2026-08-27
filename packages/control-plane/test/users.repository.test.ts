/**
 * The identity projection's two awkward edges.
 *
 * Neither is about the happy path — a GetItem returning a row needs no test to believe.
 * What is worth pinning is the behaviour every caller silently depends on and no caller
 * can see:
 *
 *   **`batchGet` must retry `UnprocessedKeys`.** DynamoDB reports a partial throttle by
 *   returning the keys it did not read rather than by raising, so dropping them looks
 *   exactly like "these people have no profile row" — names that vanish under load and
 *   reappear afterwards, which is close to undiagnosable from a screenshot.
 *
 *   **Emails are stored lowered.** The `by-email` GSI is a partition key, which is
 *   case-sensitive, while Cognito's sign-in alias is not. If the two disagree, Stage 3's
 *   invite-accept silently fails to find an account that exists and creates a second one.
 */
import { describe, expect, it } from 'vitest';
import { UsersRepository } from '../src/repositories/users.repository.js';
import type { UserProfile } from '../src/types.js';

const NOW = '2026-08-27T00:00:00.000Z';

function profile(userId: string, email: string): UserProfile {
  return {
    user_id: userId,
    email,
    display_name: `User ${userId}`,
    preferences: {},
    created_at: NOW,
    updated_at: NOW,
  };
}

/** Captures what was sent, and replies with whatever the test scripted. */
function clientOf(responses: unknown[]) {
  const sent: Record<string, unknown>[] = [];
  const queue = [...responses];
  const client = {
    send: (command: { input: Record<string, unknown> }) => {
      sent.push(command.input);
      return Promise.resolve(queue.shift() ?? {});
    },
  } as unknown as ConstructorParameters<typeof UsersRepository>[0];
  return { client, sent };
}

describe('batchGet', () => {
  it('retries the keys DynamoDB could not process', async () => {
    const { client, sent } = clientOf([
      {
        Responses: { users: [profile('a', 'a@example.test')] },
        UnprocessedKeys: { users: { Keys: [{ user_id: 'b' }] } },
      },
      { Responses: { users: [profile('b', 'b@example.test')] } },
    ]);

    const found = await new UsersRepository(client, 'users').batchGet(['a', 'b']);

    expect([...found.keys()].sort()).toEqual(['a', 'b']);
    expect(sent).toHaveLength(2);
    // The retry asks for exactly the key that came back unprocessed, not the whole batch.
    expect(sent[1]).toMatchObject({ RequestItems: { users: { Keys: [{ user_id: 'b' }] } } });
  });

  it('omits ids with no row rather than failing', async () => {
    const { client } = clientOf([{ Responses: { users: [profile('a', 'a@example.test')] } }]);

    const found = await new UsersRepository(client, 'users').batchGet(['a', 'nobody']);

    expect(found.has('a')).toBe(true);
    expect(found.has('nobody')).toBe(false);
  });

  it('de-duplicates ids and asks for nothing when given nothing', async () => {
    const { client, sent } = clientOf([{ Responses: { users: [profile('a', 'a@example.test')] } }]);
    const repo = new UsersRepository(client, 'users');

    await repo.batchGet(['a', 'a', 'a']);
    expect(sent[0]).toMatchObject({ RequestItems: { users: { Keys: [{ user_id: 'a' }] } } });

    // A member list of people who are all already known must not cost a round trip.
    expect(await repo.batchGet([])).toEqual(new Map());
    expect(sent).toHaveLength(1);
  });

  it('splits a list longer than one BatchGetItem allows', async () => {
    const ids = Array.from({ length: 150 }, (_, index) => `user-${String(index)}`);
    const { client, sent } = clientOf([{ Responses: { users: [] } }, { Responses: { users: [] } }]);

    await new UsersRepository(client, 'users').batchGet(ids);

    expect(sent).toHaveLength(2);
    expect(
      (sent[0] as { RequestItems: { users: { Keys: unknown[] } } }).RequestItems.users.Keys,
    ).toHaveLength(100);
    expect(
      (sent[1] as { RequestItems: { users: { Keys: unknown[] } } }).RequestItems.users.Keys,
    ).toHaveLength(50);
  });
});

describe('email case', () => {
  it('stores a lowered email so the GSI matches a case-insensitive sign-in alias', async () => {
    const { client, sent } = clientOf([{}]);

    const written = await new UsersRepository(client, 'users').put(
      profile('a', 'Ayanda@Example.Test'),
    );

    expect(sent[0]).toMatchObject({ Item: { email: 'ayanda@example.test' } });
    // The returned profile keeps what the caller passed — only the stored form is lowered.
    expect(written.email).toBe('Ayanda@Example.Test');
  });

  it('lowers the email it looks up by, so either casing finds the account', async () => {
    const { client, sent } = clientOf([{ Items: [profile('a', 'ayanda@example.test')] }]);

    const found = await new UsersRepository(client, 'users').getByEmail('Ayanda@Example.Test');

    expect(found?.user_id).toBe('a');
    expect(sent[0]).toMatchObject({
      ExpressionAttributeValues: { ':email': 'ayanda@example.test' },
    });
  });
});

describe('upsertProfile', () => {
  it('creates the row when there is none, without a prior read', async () => {
    const { client, sent } = clientOf([
      { Attributes: { ...profile('a', 'a@example.test'), display_name: 'Ayanda Ntuli' } },
    ]);

    const written = await new UsersRepository(client, 'users').upsertProfile({
      userId: 'a',
      email: 'A@Example.Test',
      displayName: 'Ayanda Ntuli',
      now: NOW,
    });

    expect(written.display_name).toBe('Ayanda Ntuli');
    const input = sent[0] as {
      UpdateExpression: string;
      ExpressionAttributeValues: Record<string, unknown>;
    };
    expect(input.ExpressionAttributeValues[':email']).toBe('a@example.test');
    // `created_at` is only set on the first write; a later update must not reset it.
    expect(input.UpdateExpression).toContain('created_at = if_not_exists(created_at, :now)');
  });

  it('leaves existing preferences alone when none are supplied', async () => {
    const { client, sent } = clientOf([{ Attributes: profile('a', 'a@example.test') }]);

    await new UsersRepository(client, 'users').upsertProfile({
      userId: 'a',
      email: 'a@example.test',
      displayName: 'Ayanda Ntuli',
      now: NOW,
    });

    // The row still has to satisfy the schema if this is its first write, hence the
    // default — but an existing object must not be flattened by a name change.
    expect((sent[0] as { UpdateExpression: string }).UpdateExpression).toContain(
      'preferences = if_not_exists(preferences, :empty_preferences)',
    );
  });

  it('replaces preferences wholesale when they are supplied', async () => {
    const { client, sent } = clientOf([
      { Attributes: { ...profile('a', 'a@example.test'), preferences: { theme: 'dark' } } },
    ]);

    const written = await new UsersRepository(client, 'users').upsertProfile({
      userId: 'a',
      email: 'a@example.test',
      preferences: { theme: 'dark' },
      now: NOW,
    });

    expect(written.preferences).toEqual({ theme: 'dark' });
    const input = sent[0] as { UpdateExpression: string };
    expect(input.UpdateExpression).toContain('preferences = :preferences');
    // Clearing a preference has to be expressible, so this is a replace, not a merge.
    expect(input.UpdateExpression).not.toContain('if_not_exists(preferences');
    // A profile update that names nothing must not blank the display name.
    expect(input.UpdateExpression).not.toContain('display_name');
  });
});
