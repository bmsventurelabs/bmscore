import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ProvisioningJobSchema, type ProvisioningJob, type ProvisioningStep } from '../types.js';

/**
 * Table `provisioning_jobs`: PK `provisioning_job_id`.
 * GSI `by-organisation`: PK `organisation_id`, SK `created_at`.
 *
 * Records the fields plan.md §9 requires (lines 416-423) and gives the provisioner
 * a durable memo of which physical resources an earlier attempt already created,
 * so a retry re-uses them instead of building a second cluster (line 412).
 */
export const PROVISIONING_JOBS_BY_ORGANISATION_INDEX = 'by-organisation';

export class ProvisioningJobsRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async get(provisioningJobId: string): Promise<ProvisioningJob | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { provisioning_job_id: provisioningJobId },
        ConsistentRead: true,
      }),
    );
    return result.Item ? ProvisioningJobSchema.parse(result.Item) : undefined;
  }

  /** Most recent job for an organisation — the idempotency lookup before starting work. */
  async latestForOrganisation(organisationId: string): Promise<ProvisioningJob | undefined> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: PROVISIONING_JOBS_BY_ORGANISATION_INDEX,
        KeyConditionExpression: '#organisation_id = :organisation_id',
        ExpressionAttributeNames: { '#organisation_id': 'organisation_id' },
        ExpressionAttributeValues: { ':organisation_id': organisationId },
        ScanIndexForward: false,
        Limit: 1,
      }),
    );
    const item = result.Items?.[0];
    return item ? ProvisioningJobSchema.parse(item) : undefined;
  }

  async put(job: ProvisioningJob): Promise<ProvisioningJob> {
    const parsed = ProvisioningJobSchema.parse(job);
    await this.client.send(new PutCommand({ TableName: this.tableName, Item: parsed }));
    return parsed;
  }

  async setStep(
    provisioningJobId: string,
    step: ProvisioningStep,
    now: string = new Date().toISOString(),
  ): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { provisioning_job_id: provisioningJobId },
        UpdateExpression: 'SET current_step = :step, updated_at = :now',
        ExpressionAttributeValues: { ':step': step, ':now': now },
        ConditionExpression: 'attribute_exists(provisioning_job_id)',
      }),
    );
  }

  /**
   * Merges physical resource ids discovered or created by a step. Written before the
   * resource is used so a crash mid-step still leaves a trail for the next attempt.
   */
  async recordResourceIds(
    provisioningJobId: string,
    resourceIds: Record<string, string>,
    now: string = new Date().toISOString(),
  ): Promise<void> {
    const names: Record<string, string> = { '#resource_ids': 'resource_ids' };
    const values: Record<string, unknown> = { ':now': now };
    const assignments: string[] = ['updated_at = :now'];

    for (const [key, value] of Object.entries(resourceIds)) {
      names[`#rid_${key}`] = key;
      values[`:rid_${key}`] = value;
      assignments.push(`#resource_ids.#rid_${key} = :rid_${key}`);
    }

    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { provisioning_job_id: provisioningJobId },
        UpdateExpression: `SET ${assignments.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ConditionExpression: 'attribute_exists(provisioning_job_id)',
      }),
    );
  }

  async recordFailure(
    provisioningJobId: string,
    error: string,
    now: string = new Date().toISOString(),
  ): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { provisioning_job_id: provisioningJobId },
        UpdateExpression: 'SET current_step = :step, #error = :error, updated_at = :now',
        ExpressionAttributeNames: { '#error': 'error' },
        ExpressionAttributeValues: {
          ':step': 'failed' satisfies ProvisioningStep,
          ':error': error.slice(0, 2000),
          ':now': now,
        },
        ConditionExpression: 'attribute_exists(provisioning_job_id)',
      }),
    );
  }
}
