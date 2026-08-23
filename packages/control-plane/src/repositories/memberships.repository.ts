import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { MembershipSchema, type Membership } from '../types.js';

/**
 * Table `memberships`: PK `user_id`, SK `organisation_id`.
 * GSI `by-organisation`: PK `organisation_id`, SK `user_id` — lists an org's members.
 *
 * This table is the authorization source of truth. `getMembership` is what turns a
 * browser-supplied organisation id into proven access (plan.md line 328); nothing
 * else in the system is permitted to make that judgement.
 */
export const MEMBERSHIPS_BY_ORGANISATION_INDEX = 'by-organisation';

export class MembershipsRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async getMembership(userId: string, organisationId: string): Promise<Membership | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { user_id: userId, organisation_id: organisationId },
        // Authorization decisions must not read a stale replica.
        ConsistentRead: true,
      }),
    );
    return result.Item ? MembershipSchema.parse(result.Item) : undefined;
  }

  async listForUser(userId: string): Promise<Membership[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: '#user_id = :user_id',
        ExpressionAttributeNames: { '#user_id': 'user_id' },
        ExpressionAttributeValues: { ':user_id': userId },
      }),
    );
    return (result.Items ?? []).map((item) => MembershipSchema.parse(item));
  }

  async listForOrganisation(organisationId: string): Promise<Membership[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: MEMBERSHIPS_BY_ORGANISATION_INDEX,
        KeyConditionExpression: '#organisation_id = :organisation_id',
        ExpressionAttributeNames: { '#organisation_id': 'organisation_id' },
        ExpressionAttributeValues: { ':organisation_id': organisationId },
      }),
    );
    return (result.Items ?? []).map((item) => MembershipSchema.parse(item));
  }

  async put(membership: Membership): Promise<Membership> {
    const parsed = MembershipSchema.parse(membership);
    await this.client.send(new PutCommand({ TableName: this.tableName, Item: parsed }));
    return parsed;
  }

  async remove(userId: string, organisationId: string): Promise<void> {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { user_id: userId, organisation_id: organisationId },
      }),
    );
  }
}
