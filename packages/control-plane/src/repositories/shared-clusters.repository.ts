import {
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ConflictError } from '@bmscore/shared';
import {
  ReadySharedClusterSchema,
  SharedClusterSchema,
  type ReadySharedCluster,
  type SharedCluster,
} from '../types.js';

const IMMUTABLE_ATTRIBUTES = new Set(['shared_cluster_id', 'created_at']);

/** The single shared cluster v1 bootstraps. The table shape admits more; nothing creates them yet. */
export const DEFAULT_SHARED_CLUSTER_ID = 'default';

/**
 * Table `shared_clusters`: PK `shared_cluster_id`.
 *
 * Unlike `tenant_registry`, rows here are not created on a request path — a shared
 * cluster is bootstrapped by an operator script and then read by every subsequent
 * shared-plan organisation creation. So the read is the hot path and the write is rare,
 * the reverse of the registry.
 *
 * Never stores a database password; only `master_secret_arn` (plan.md line 283).
 */
export class SharedClustersRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async get(sharedClusterId: string): Promise<SharedCluster | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { shared_cluster_id: sharedClusterId },
        // Placement reads this to decide where a tenant's data will live; a stale read
        // could point a new tenant at a cluster that was just marked `deleting`.
        ConsistentRead: true,
      }),
    );
    return result.Item ? SharedClusterSchema.parse(result.Item) : undefined;
  }

  /**
   * Reads a cluster that is ready to receive tenants, or throws explaining which
   * precondition failed.
   *
   * Placement is the one caller that must not proceed on a half-provisioned cluster: it
   * writes the endpoint into a tenant's registry row, and a row pointing nowhere is a
   * tenant that can never connect. Failing here with a specific message beats a null
   * deref three steps later in a Fargate task.
   */
  async requireReady(sharedClusterId: string): Promise<ReadySharedCluster> {
    const cluster = await this.get(sharedClusterId);
    if (!cluster) {
      throw new ConflictError(
        `Shared cluster '${sharedClusterId}' does not exist. Bootstrap it with ` +
          '`pnpm shared-cluster:up` before creating organisations on a shared plan.',
      );
    }
    if (cluster.status !== 'active') {
      throw new ConflictError(
        `Shared cluster '${sharedClusterId}' is '${cluster.status}', not 'active'; ` +
          'no new tenant can be placed on it.',
      );
    }
    const ready = ReadySharedClusterSchema.safeParse(cluster);
    if (!ready.success) {
      throw new ConflictError(
        `Shared cluster '${sharedClusterId}' is marked active but is missing connection ` +
          `details: ${ready.error.issues.map((issue) => issue.path.join('.')).join(', ')}`,
      );
    }
    return ready.data;
  }

  /** Bootstrap write. Conditional so re-running the script cannot silently replace a live cluster. */
  async create(cluster: SharedCluster): Promise<SharedCluster> {
    const parsed = SharedClusterSchema.parse(cluster);
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: parsed,
          ConditionExpression: 'attribute_not_exists(shared_cluster_id)',
        }),
      );
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictError(`Shared cluster '${cluster.shared_cluster_id}' already exists`);
      }
      throw error;
    }
    return parsed;
  }

  async patch(
    sharedClusterId: string,
    patch: Partial<Omit<SharedCluster, 'shared_cluster_id' | 'created_at'>>,
    now: string = new Date().toISOString(),
  ): Promise<SharedCluster> {
    const fields: Record<string, unknown> = { ...patch, updated_at: now };

    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const assignments: string[] = [];

    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      if (IMMUTABLE_ATTRIBUTES.has(key)) continue;
      names[`#${key}`] = key;
      values[`:${key}`] = value;
      assignments.push(`#${key} = :${key}`);
    }

    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { shared_cluster_id: sharedClusterId },
        UpdateExpression: `SET ${assignments.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ConditionExpression: 'attribute_exists(shared_cluster_id)',
        ReturnValues: 'ALL_NEW',
      }),
    );
    return SharedClusterSchema.parse(result.Attributes);
  }

  /**
   * Moves the occupancy counter by `delta`.
   *
   * An atomic `ADD` rather than read-modify-write because two organisations can be
   * created concurrently, and the version of this that reads then writes loses one of
   * them. The counter is advisory either way — see `SharedClusterSchema.tenant_count` —
   * but a counter that drifts *because of a race we could have avoided* is worse than
   * useless, because it looks like a placement bug.
   */
  async adjustTenantCount(
    sharedClusterId: string,
    delta: number,
    now: string = new Date().toISOString(),
  ): Promise<SharedCluster> {
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { shared_cluster_id: sharedClusterId },
        UpdateExpression: 'ADD tenant_count :delta SET updated_at = :now',
        ExpressionAttributeValues: { ':delta': delta, ':now': now },
        ConditionExpression: 'attribute_exists(shared_cluster_id)',
        ReturnValues: 'ALL_NEW',
      }),
    );
    return SharedClusterSchema.parse(result.Attributes);
  }

  /** Operator tooling only — one row today, and never called on a request path. */
  async listAll(): Promise<SharedCluster[]> {
    const clusters: SharedCluster[] = [];
    let cursor: Record<string, unknown> | undefined;

    do {
      const result = await this.client.send(
        new ScanCommand({ TableName: this.tableName, ExclusiveStartKey: cursor }),
      );
      for (const item of result.Items ?? []) {
        clusters.push(SharedClusterSchema.parse(item));
      }
      cursor = result.LastEvaluatedKey;
    } while (cursor);

    return clusters;
  }
}
