import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TenantUsageDailySchema, type TenantUsageDaily } from '../types.js';

/**
 * Table `tenant_usage_daily`: PK `organisation_id`, SK `usage_date`.
 *
 * plan.md §6 lists this table as part of the control plane; Phase 1 created it and
 * exposed reads, and Phase 5 adds the writer `UsageAggregator` uses.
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

  /**
   * Replaces a day's row outright.
   *
   * Deliberately a full overwrite rather than an incremental `ADD`. The aggregator
   * recomputes each day's totals from the tenant's own tables on every sweep, so the
   * numbers it holds are already complete — and a whole-row write is idempotent, where
   * an increment would need a watermark to survive a re-run or an overlapping sweep.
   * That is the same "idempotent by construction, not by bookkeeping" choice the outbox
   * and the approval upserts already make.
   */
  async upsert(entry: TenantUsageDaily): Promise<void> {
    await this.client.send(
      new PutCommand({ TableName: this.tableName, Item: TenantUsageDailySchema.parse(entry) }),
    );
  }
}
