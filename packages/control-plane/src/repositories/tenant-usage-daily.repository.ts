import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TenantUsageDailySchema, type TenantUsageDaily } from '../types.js';

/**
 * Table `tenant_usage_daily`: PK `organisation_id`, SK `usage_date`.
 *
 * plan.md §6 lists this table as part of the control plane, so Phase 1 creates it
 * and exposes reads. Metering writes belong to Phase 5 (Operations Layer) and are
 * deliberately absent here rather than half-implemented.
 */
export class TenantUsageDailyRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async get(organisationId: string, usageDate: string): Promise<TenantUsageDaily | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { organisation_id: organisationId, usage_date: usageDate },
      }),
    );
    return result.Item ? TenantUsageDailySchema.parse(result.Item) : undefined;
  }
}
