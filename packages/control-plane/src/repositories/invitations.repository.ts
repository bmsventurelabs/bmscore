import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { ConflictError } from '@bmscore/shared';
import { InvitationSchema, type Invitation, type InvitationStatus } from '../types.js';

/**
 * Table `invitations`: PK `organisation_id`, SK `invitation_id`.
 *
 * GSI `by-token-hash`: PK `token_hash` — how accepting finds a row from a link, with no
 * organisation id to narrow by. It is the only access pattern in the control plane that
 * starts from something a stranger holds, which is why the *hash* is the key: see
 * `invitation-token.ts`.
 *
 * GSI `by-email`: PK `email`, SK `organisation_id` — "has this address already been
 * invited here?", asked before creating a second invitation for somebody who is already
 * waiting on one.
 *
 * Nothing in this file decides anything. It stores and retrieves rows; whether an
 * invitation may be accepted is `members.ts`'s judgement, made from the row plus the
 * clock plus the caller. The one exception is the conditional writes below, which are
 * not judgement but atomicity — two browsers clicking Accept at the same moment must
 * produce one membership, and only the database can settle that.
 */
export const INVITATIONS_BY_TOKEN_HASH_INDEX = 'by-token-hash';
export const INVITATIONS_BY_EMAIL_INDEX = 'by-email';

export class InvitationsRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async create(invitation: Invitation): Promise<Invitation> {
    const parsed = InvitationSchema.parse(invitation);
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...parsed, email: parsed.email.toLowerCase() },
        ConditionExpression: 'attribute_not_exists(invitation_id)',
      }),
    );
    return parsed;
  }

  async get(organisationId: string, invitationId: string): Promise<Invitation | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { organisation_id: organisationId, invitation_id: invitationId },
        ConsistentRead: true,
      }),
    );
    return result.Item ? InvitationSchema.parse(result.Item) : undefined;
  }

  async listForOrganisation(organisationId: string): Promise<Invitation[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: '#organisation_id = :organisation_id',
        ExpressionAttributeNames: { '#organisation_id': 'organisation_id' },
        ExpressionAttributeValues: { ':organisation_id': organisationId },
      }),
    );
    return (result.Items ?? []).map((item) => InvitationSchema.parse(item));
  }

  /**
   * The row a link points at, or `undefined`.
   *
   * Eventually consistent, because a GSI cannot be read any other way. That is safe
   * here and it is worth saying why: the only thing this decides is *which* row to then
   * act on, and every act on it is a conditional write against the base table, which is
   * strongly consistent. A stale index can therefore make an accept fail and be
   * retried; it cannot make one succeed twice.
   */
  async findByTokenHash(tokenHash: string): Promise<Invitation | undefined> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: INVITATIONS_BY_TOKEN_HASH_INDEX,
        KeyConditionExpression: '#token_hash = :token_hash',
        ExpressionAttributeNames: { '#token_hash': 'token_hash' },
        ExpressionAttributeValues: { ':token_hash': tokenHash },
        Limit: 1,
      }),
    );
    const item = result.Items?.[0];
    return item ? InvitationSchema.parse(item) : undefined;
  }

  /** Every invitation ever sent to an address, in any organisation and any state. */
  async listForEmail(email: string): Promise<Invitation[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: INVITATIONS_BY_EMAIL_INDEX,
        KeyConditionExpression: '#email = :email',
        ExpressionAttributeNames: { '#email': 'email' },
        ExpressionAttributeValues: { ':email': email.toLowerCase() },
      }),
    );
    return (result.Items ?? []).map((item) => InvitationSchema.parse(item));
  }

  /**
   * Re-mints a pending invitation: new token, new expiry, same row.
   *
   * Conditional on still being `pending`, so resending an invitation somebody accepted
   * a second earlier cannot put it back into circulation.
   */
  async refreshToken(input: {
    organisationId: string;
    invitationId: string;
    tokenHash: string;
    expiresAt: string;
    now: string;
  }): Promise<Invitation> {
    return this.updatePending(input.organisationId, input.invitationId, {
      UpdateExpression: 'SET token_hash = :token_hash, expires_at = :expires_at, updated_at = :now',
      ExpressionAttributeValues: {
        ':token_hash': input.tokenHash,
        ':expires_at': input.expiresAt,
        ':now': input.now,
      },
    });
  }

  /**
   * Consumes an invitation.
   *
   * The condition is what makes two simultaneous accepts produce one membership: the
   * second sees `status` already `accepted` and raises, rather than writing a second
   * row over the first with a different `accepted_by`.
   */
  async markAccepted(input: {
    organisationId: string;
    invitationId: string;
    acceptedBy: string;
    now: string;
  }): Promise<Invitation> {
    return this.updatePending(input.organisationId, input.invitationId, {
      UpdateExpression:
        'SET #status = :accepted, accepted_by = :accepted_by, accepted_at = :now, updated_at = :now',
      ExpressionAttributeValues: {
        ':accepted': 'accepted' satisfies InvitationStatus,
        ':accepted_by': input.acceptedBy,
        ':now': input.now,
      },
    });
  }

  async markRevoked(input: {
    organisationId: string;
    invitationId: string;
    revokedBy: string;
    now: string;
  }): Promise<Invitation> {
    return this.updatePending(input.organisationId, input.invitationId, {
      UpdateExpression:
        'SET #status = :revoked, revoked_by = :revoked_by, revoked_at = :now, updated_at = :now',
      ExpressionAttributeValues: {
        ':revoked': 'revoked' satisfies InvitationStatus,
        ':revoked_by': input.revokedBy,
        ':now': input.now,
      },
    });
  }

  /** Only for tests and for an operator clearing a mistake; nothing in a route calls it. */
  async remove(organisationId: string, invitationId: string): Promise<void> {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { organisation_id: organisationId, invitation_id: invitationId },
      }),
    );
  }

  /**
   * Every state change an invitation has shares one shape: it must still be pending,
   * and it must still exist. Writing that condition once means a new transition cannot
   * be added without it.
   */
  private async updatePending(
    organisationId: string,
    invitationId: string,
    update: {
      UpdateExpression: string;
      ExpressionAttributeValues: Record<string, unknown>;
    },
  ): Promise<Invitation> {
    try {
      const result = await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { organisation_id: organisationId, invitation_id: invitationId },
          ...update,
          ConditionExpression: 'attribute_exists(invitation_id) AND #status = :pending',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ...update.ExpressionAttributeValues,
            ':pending': 'pending' satisfies InvitationStatus,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return InvitationSchema.parse(result.Attributes);
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        // Indistinguishable on purpose: whether it was accepted a moment ago, revoked,
        // or never existed, the caller's next move is the same and the difference is
        // not theirs to learn from a race.
        throw new ConflictError('This invitation is no longer pending');
      }
      throw error;
    }
  }
}
