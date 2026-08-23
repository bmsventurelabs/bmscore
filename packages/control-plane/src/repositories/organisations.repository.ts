import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { ConflictError } from '@bmscore/shared';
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
}
