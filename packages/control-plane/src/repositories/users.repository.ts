import {
  BatchGetCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import {
  UserProfileSchema,
  type Compliance,
  type UserPreferences,
  type UserProfile,
} from '../types.js';

/**
 * GSI answering "who is this email address?" — needed by invite-accept in Stage 3, and
 * by the backfill script, neither of which knows a `sub` before it has looked one up.
 */
export const USERS_BY_EMAIL_INDEX = 'by-email';

/** DynamoDB caps one BatchGetItem at 100 keys, whatever the payload size. */
const BATCH_GET_LIMIT = 100;

/**
 * Table `users`: PK `user_id`. GSI `by-email`: PK `email`.
 *
 * The read side of the identity projection described on `UserProfileSchema`. Every
 * method here is deliberately about *rendering* a person rather than about deciding
 * anything: nothing in this file is consulted for authorisation, and a caller that
 * cannot find a row should degrade to showing an id, never to granting or refusing.
 *
 * Reads are eventually consistent by default, unlike `MembershipsRepository.getMembership`.
 * That is the same distinction stated the other way round: a membership read decides
 * access and must not see a stale replica, while a display name that is a second out of
 * date renders a slightly old name and nothing else.
 */
export class UsersRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async get(userId: string): Promise<UserProfile | undefined> {
    const result = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { user_id: userId } }),
    );
    return result.Item ? UserProfileSchema.parse(result.Item) : undefined;
  }

  /**
   * The account for an email address, or `undefined`.
   *
   * Consistent reads are not available on a global secondary index at all, so this is
   * eventually consistent by construction. Anything that would be unsafe to decide on a
   * few seconds of staleness must not be decided here.
   */
  async getByEmail(email: string): Promise<UserProfile | undefined> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: USERS_BY_EMAIL_INDEX,
        KeyConditionExpression: '#email = :email',
        ExpressionAttributeNames: { '#email': 'email' },
        ExpressionAttributeValues: { ':email': email.toLowerCase() },
        Limit: 1,
      }),
    );
    const item = result.Items?.[0];
    return item ? UserProfileSchema.parse(item) : undefined;
  }

  /**
   * Profiles for a set of ids, in one round trip per hundred.
   *
   * **Ids with no row are simply absent from the result**, which is the contract every
   * caller is built on: a member list has to render a person the projection has not
   * caught up with — or never had, for an account created before this table existed —
   * rather than fail. Callers fall back to the id itself.
   *
   * `UnprocessedKeys` is retried because DynamoDB returns it for a partial throttle
   * rather than raising, and silently dropping those would look exactly like the
   * "no row" case above: names that vanish under load and come back afterwards.
   */
  async batchGet(userIds: readonly string[]): Promise<Map<string, UserProfile>> {
    const found = new Map<string, UserProfile>();
    const unique = [...new Set(userIds)].filter((id) => id.length > 0);

    for (let index = 0; index < unique.length; index += BATCH_GET_LIMIT) {
      let keys = unique
        .slice(index, index + BATCH_GET_LIMIT)
        .map((userId) => ({ user_id: userId }));

      while (keys.length > 0) {
        const result = await this.client.send(
          new BatchGetCommand({ RequestItems: { [this.tableName]: { Keys: keys } } }),
        );

        for (const item of result.Responses?.[this.tableName] ?? []) {
          const profile = UserProfileSchema.parse(item);
          found.set(profile.user_id, profile);
        }

        keys = (result.UnprocessedKeys?.[this.tableName]?.Keys ?? []) as { user_id: string }[];
      }
    }

    return found;
  }

  /** Full overwrite. Used by the PostConfirmation trigger and the backfill script. */
  async put(profile: UserProfile): Promise<UserProfile> {
    const parsed = UserProfileSchema.parse(profile);
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        // The GSI partition key must be searchable case-insensitively, and Cognito
        // sign-in aliases are already case-insensitive — so the stored form is the
        // lowered one and `getByEmail` lowers its argument to match.
        Item: { ...parsed, email: parsed.email.toLowerCase() },
      }),
    );
    return parsed;
  }

  /**
   * Changes the parts of a profile a person owns, creating the row if it is absent.
   *
   * An upsert rather than a plain update because `PATCH /api/me` is the first thing a
   * user registered before this table existed will touch, and failing them on a missing
   * row would make the backfill script a prerequisite for the feature working at all
   * rather than a tidy-up. `email` therefore has to be supplied by the caller, which has
   * just verified it against the token.
   *
   * Preferences are replaced wholesale, not merged: a caller that reads then writes can
   * clear a preference, whereas a deep merge makes "unset this" inexpressible.
   */
  async upsertProfile(input: {
    userId: string;
    email: string;
    displayName?: string | undefined;
    preferences?: UserPreferences | undefined;
    now: string;
  }): Promise<UserProfile> {
    const sets = [
      '#email = :email',
      'updated_at = :now',
      'created_at = if_not_exists(created_at, :now)',
    ];
    const names: Record<string, string> = { '#email': 'email' };
    const values: Record<string, unknown> = {
      ':email': input.email.toLowerCase(),
      ':now': input.now,
    };

    if (input.displayName !== undefined) {
      sets.push('display_name = :display_name');
      values[':display_name'] = input.displayName;
    }

    if (input.preferences !== undefined) {
      sets.push('preferences = :preferences');
      values[':preferences'] = input.preferences;
    } else {
      // A row created by this path still has to satisfy the schema, which requires
      // `preferences` to be an object — but an existing row's must not be flattened.
      sets.push('preferences = if_not_exists(preferences, :empty_preferences)');
      values[':empty_preferences'] = {};
    }

    // Never overwritten by a profile update. `compliance` records that something
    // happened — an acceptance, a consent decision — and `PATCH /api/me` replacing it
    // wholesale the way it replaces preferences would erase that quietly.
    sets.push('compliance = if_not_exists(compliance, :empty_compliance)');
    values[':empty_compliance'] = {};

    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { user_id: input.userId },
        UpdateExpression: `SET ${sets.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );

    return UserProfileSchema.parse(result.Attributes);
  }

  /**
   * Records an acceptance or a consent decision.
   *
   * Merged into the existing object rather than replacing it, because the two halves are
   * decided at different moments: somebody accepts terms at sign-up and answers the
   * cookie banner on their first visit, and neither should clear the other.
   *
   * A read-then-write rather than a DynamoDB nested-attribute update. The alternative is
   * `SET compliance.terms_version = :v`, which fails outright when `compliance` does not
   * exist yet — the exact case a profile written before this field existed is in.
   */
  async recordCompliance(input: {
    userId: string;
    compliance: Compliance;
    now: string;
  }): Promise<UserProfile> {
    const existing = await this.get(input.userId);

    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { user_id: input.userId },
        UpdateExpression: 'SET compliance = :compliance, updated_at = :now',
        // Refuses to create a row. Consent for an account that does not exist is not a
        // thing, and an upsert here would write a profile with no email that fails to
        // parse on the next read.
        ConditionExpression: 'attribute_exists(user_id)',
        ExpressionAttributeValues: {
          ':compliance': { ...(existing?.compliance ?? {}), ...input.compliance },
          ':now': input.now,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );

    return UserProfileSchema.parse(result.Attributes);
  }
}
