import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { ConflictError, NotFoundError } from '@bmscore/shared';
import { OrganisationSchema, type Organisation } from '../types.js';

/** Table `organisations`: PK `organisation_id`. */
export class OrganisationsRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async get(organisationId: string): Promise<Organisation | undefined> {
    const result = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { organisation_id: organisationId } }),
    );
    return result.Item ? OrganisationSchema.parse(result.Item) : undefined;
  }

  /** Fails if the organisation id is already taken, so a replayed create cannot clobber. */
  async create(organisation: Organisation): Promise<Organisation> {
    const parsed = OrganisationSchema.parse(organisation);
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: parsed,
          ConditionExpression: 'attribute_not_exists(organisation_id)',
        }),
      );
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictError(`Organisation ${parsed.organisation_id} already exists`);
      }
      throw error;
    }
    return parsed;
  }

  async put(organisation: Organisation): Promise<Organisation> {
    const parsed = OrganisationSchema.parse(organisation);
    await this.client.send(new PutCommand({ TableName: this.tableName, Item: parsed }));
    return parsed;
  }

  /**
   * Renames an organisation.
   *
   * An UpdateItem rather than a read-modify-`put`, so two administrators renaming at
   * once cannot have one silently restore `created_by` or `created_at` from a copy read
   * before the other's write. The condition makes a rename of something that does not
   * exist a 404 rather than a create.
   *
   * The name is metadata and touches nothing physical: the database, the role and the
   * bucket are all named from the **organisation id** (§1.4), which is why this is a
   * one-attribute write and not a migration.
   */
  async rename(input: {
    organisationId: string;
    name: string;
    now: string;
  }): Promise<Organisation> {
    try {
      const result = await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { organisation_id: input.organisationId },
          UpdateExpression: 'SET #name = :name, updated_at = :now',
          ConditionExpression: 'attribute_exists(organisation_id)',
          ExpressionAttributeNames: { '#name': 'name' },
          ExpressionAttributeValues: { ':name': input.name, ':now': input.now },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return OrganisationSchema.parse(result.Attributes);
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        throw new NotFoundError('Organisation not found');
      }
      throw error;
    }
  }
}
