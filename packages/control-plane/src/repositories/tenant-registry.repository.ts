import {
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ConflictError } from '@bmscore/shared';
import {
  TenantRegistryEntrySchema,
  type TenantRegistryEntry,
  type TenantStatus,
} from '../types.js';

/**
 * Attributes `patch` will never write: the partition key, and the two values that
 * describe when and as what the tenant came into existence.
 */
const IMMUTABLE_ATTRIBUTES = new Set(['organisation_id', 'tenant_id', 'created_at']);

/**
 * Table `tenant_registry`: PK `organisation_id`.
 *
 * One organisation maps to exactly one tenant data plane (plan.md §2, "1 organisation
 * = 1 isolated Aurora PostgreSQL cluster"), so the organisation id is the natural
 * primary key — the schema itself makes a second cluster per org unrepresentable.
 *
 * Never stores a database password; only `runtime_secret_arn` (plan.md line 283).
 */
export class TenantRegistryRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async get(organisationId: string): Promise<TenantRegistryEntry | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { organisation_id: organisationId },
        // Tenant resolution gates database access; never serve it from a stale read.
        ConsistentRead: true,
      }),
    );
    return result.Item ? TenantRegistryEntrySchema.parse(result.Item) : undefined;
  }

  /**
   * Writes the initial `provisioning` row. The condition expression is the first
   * line of idempotency defence: a duplicate "create organisation" cannot produce a
   * second registry row, and therefore cannot start a second cluster.
   */
  async create(entry: TenantRegistryEntry): Promise<TenantRegistryEntry> {
    const parsed = TenantRegistryEntrySchema.parse(entry);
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
        throw new ConflictError(
          `Tenant registry entry already exists for ${entry.organisation_id}`,
        );
      }
      throw error;
    }
    return parsed;
  }

  /** Partial update used by each provisioning step as physical resources come into being. */
  async patch(
    organisationId: string,
    patch: Partial<Omit<TenantRegistryEntry, 'organisation_id' | 'tenant_id' | 'created_at'>>,
    now: string = new Date().toISOString(),
  ): Promise<TenantRegistryEntry> {
    const fields: Record<string, unknown> = { ...patch, updated_at: now };

    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const assignments: string[] = [];

    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      // The `Omit` in the signature does not stop a caller passing a whole registry
      // entry — TypeScript only excess-property-checks object literals, so a variable
      // slips through. DynamoDB then rejects the update for touching the key, which
      // reads as a validation error about an attribute the caller never meant to set.
      // Dropping the immutable attributes here keeps that a no-op instead.
      if (IMMUTABLE_ATTRIBUTES.has(key)) continue;
      names[`#${key}`] = key;
      values[`:${key}`] = value;
      assignments.push(`#${key} = :${key}`);
    }

    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { organisation_id: organisationId },
        UpdateExpression: `SET ${assignments.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ConditionExpression: 'attribute_exists(organisation_id)',
        ReturnValues: 'ALL_NEW',
      }),
    );
    return TenantRegistryEntrySchema.parse(result.Attributes);
  }

  async setStatus(organisationId: string, status: TenantStatus): Promise<TenantRegistryEntry> {
    return this.patch(organisationId, { status });
  }

  /**
   * Removes optional attributes outright.
   *
   * `patch` cannot do this: it skips `undefined` values (so passing one is a no-op) and
   * DynamoDB has no "set to nothing" — an attribute is either present or `REMOVE`d. The
   * distinction matters for `shared_cluster_id`, where *absent* means "on a dedicated
   * cluster" and a leftover value would keep a tenant counted against a shared cluster
   * it no longer occupies.
   */
  async removeAttributes(
    organisationId: string,
    attributes: readonly (keyof TenantRegistryEntry)[],
    now: string = new Date().toISOString(),
  ): Promise<TenantRegistryEntry> {
    const removable = attributes.filter((name) => !IMMUTABLE_ATTRIBUTES.has(name as string));
    if (removable.length === 0) {
      const current = await this.get(organisationId);
      if (!current) throw new ConflictError(`No tenant registry entry for ${organisationId}`);
      return current;
    }

    const names: Record<string, string> = { '#updated_at': 'updated_at' };
    for (const name of removable) names[`#${String(name)}`] = String(name);

    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { organisation_id: organisationId },
        UpdateExpression:
          `SET #updated_at = :now REMOVE ` + removable.map((name) => `#${String(name)}`).join(', '),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ':now': now },
        ConditionExpression: 'attribute_exists(organisation_id)',
        ReturnValues: 'ALL_NEW',
      }),
    );
    return TenantRegistryEntrySchema.parse(result.Attributes);
  }

  /**
   * Every tenant currently placed on a shared cluster.
   *
   * A scan, and therefore operator tooling only — same rule as `listAll`. This is the
   * authoritative occupancy answer when `shared_clusters.tenant_count`, which is
   * advisory and can drift, is not good enough.
   */
  async listOnSharedCluster(sharedClusterId: string): Promise<TenantRegistryEntry[]> {
    const all = await this.listAll();
    return all.filter((entry) => entry.shared_cluster_id === sharedClusterId);
  }

  /**
   * Full-table scan. Acceptable only for operator tooling — specifically the teardown
   * script, which must find every dynamically created Aurora cluster and bucket so
   * they stop billing. Never call this on a request path.
   */
  async listAll(): Promise<TenantRegistryEntry[]> {
    const entries: TenantRegistryEntry[] = [];
    let cursor: Record<string, unknown> | undefined;
    this.malformed.length = 0;

    do {
      const result = await this.client.send(
        new ScanCommand({ TableName: this.tableName, ExclusiveStartKey: cursor }),
      );
      for (const item of result.Items ?? []) {
        const parsed = TenantRegistryEntrySchema.safeParse(item);
        if (parsed.success) {
          entries.push(parsed.data);
          continue;
        }

        // One malformed row must not abort the scan for every other tenant.
        //
        // `OutboxReconciler.sweep` already states this principle — "one unreachable
        // tenant must not abort the sweep for every other tenant" — but it applies it
        // to the loop *after* this call, so a throw here stopped outbox recovery and
        // usage metering for the whole estate before either loop was reached. A single
        // unparseable item is a bounded problem; making it an unbounded one is not a
        // safer default, it is a louder one.
        //
        // Skipped rather than repaired: this cannot know what the row was meant to
        // contain. It is reported by partition key so an operator can look.
        this.malformed.push(String(item.organisation_id ?? '<no organisation_id>'));
      }
      cursor = result.LastEvaluatedKey;
    } while (cursor);

    return entries;
  }

  /**
   * Partition keys of rows the last `listAll` could not parse.
   *
   * Exposed rather than logged from in here because the repository has no logger and
   * should not grow one for this; the callers that sweep the estate do have one.
   */
  readonly malformed: string[] = [];
}
