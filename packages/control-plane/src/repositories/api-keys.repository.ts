import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ApiKeySchema, type ApiKey } from '../api-keys.js';

/**
 * Table `api-keys`: PK `api_key_id`.
 *
 * Partitioned by the **key's own id**, not by organisation, because the access pattern
 * that has to be fast is authentication: a presented key carries its id, so verifying it
 * is a single `GetItem`. Partitioning by organisation would make every authenticated
 * request a query, on the hot path of the entire API.
 *
 * GSI `by-organisation` serves the settings page, which is the rare read.
 */
export const API_KEYS_BY_ORGANISATION_INDEX = 'by-organisation';

export class ApiKeysRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  /**
   * The key a presented token names.
   *
   * `ConsistentRead`, unlike most reads in this package. This is an authorisation
   * decision — the same rule `getMembership` follows — and a revoked key served from a
   * stale replica is a credential that keeps working after somebody has been told it
   * does not.
   */
  async get(apiKeyId: string): Promise<ApiKey | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { api_key_id: apiKeyId },
        ConsistentRead: true,
      }),
    );
    return result.Item ? ApiKeySchema.parse(result.Item) : undefined;
  }

  async listForOrganisation(organisationId: string): Promise<ApiKey[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: API_KEYS_BY_ORGANISATION_INDEX,
        KeyConditionExpression: '#organisation_id = :organisation_id',
        ExpressionAttributeNames: { '#organisation_id': 'organisation_id' },
        ExpressionAttributeValues: { ':organisation_id': organisationId },
      }),
    );
    return (result.Items ?? []).map((item) => ApiKeySchema.parse(item));
  }

  async create(key: ApiKey): Promise<ApiKey> {
    const parsed = ApiKeySchema.parse(key);
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: parsed,
        ConditionExpression: 'attribute_not_exists(api_key_id)',
      }),
    );
    return parsed;
  }

  /**
   * Marks a key revoked. The row survives.
   *
   * Deleting it would make every audit row and log line that names the key resolve to
   * nothing — and "which key did this?" is the first question asked after one leaks.
   */
  async revoke(input: {
    apiKeyId: string;
    revokedBy: string;
    now: string;
  }): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { api_key_id: input.apiKeyId },
        UpdateExpression: 'SET revoked_at = :now, revoked_by = :by',
        ConditionExpression: 'attribute_exists(api_key_id)',
        ExpressionAttributeValues: { ':now': input.now, ':by': input.revokedBy },
      }),
    );
  }

  /**
   * Records that a key was used. Best-effort by construction.
   *
   * On the authentication path, so it must never fail a request: a key that works but
   * whose bookkeeping write failed is still a key that works. The caller decides *when*
   * to call this — see `shouldTouch` — so this is at most one write per key per hour.
   */
  async touch(apiKeyId: string, now: string): Promise<void> {
    await this.client
      .send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { api_key_id: apiKeyId },
          UpdateExpression: 'SET last_used_at = :now',
          ConditionExpression: 'attribute_exists(api_key_id)',
          ExpressionAttributeValues: { ':now': now },
        }),
      )
      .catch(() => undefined);
  }

  /** Only for tests and for an operator clearing a mistake. */
  async remove(apiKeyId: string): Promise<void> {
    await this.client.send(
      new DeleteCommand({ TableName: this.tableName, Key: { api_key_id: apiKeyId } }),
    );
  }
}
