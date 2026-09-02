/**
 * Table `channel-endpoints`: PK `endpoint_key`, which is `<provider>:<routeKey>`.
 *
 * ## The one rule this table exists to enforce
 *
 * **The key is our address, never the sender's** (§2.29). `apps/ingress` receives a
 * webhook, asks the adapter for *our* address on that provider — a WhatsApp
 * `phone_number_id`, a Slack `team_id:api_app_id` — and looks up which organisation owns
 * it.
 *
 * Keying on the sender instead would be a small change to this file and would turn the
 * control plane into a directory of every end customer's phone number across every
 * tenant. That is worse than it sounds: erasure (§2.25) runs per tenant database, so a
 * personal identifier recorded here is in the one place the erasure machinery cannot
 * reach. A row here therefore holds an organisation, a tenant and a channel key — and
 * nothing whatever about the person on the other end.
 *
 * ## Why the control plane and not the tenant database
 *
 * Because the question is asked *before* we know which tenant database to open. That is
 * the whole job. Ingress gets this one table read-only and no other control-plane grant
 * (`UNGRANTED_CONTROL_PLANE_TABLES` in `shared-compute-stack.ts` records the decision).
 */
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';

export const ChannelEndpointSchema = z.object({
  /** `<provider>:<routeKey>`. Built by `endpointKey`, never assembled by a caller. */
  endpoint_key: z.string().min(3),
  provider: z.string().min(1),
  organisation_id: z.string().min(1),
  /** Carried so ingress can build a queue message without resolving a tenant runtime. */
  tenant_id: z.string().min(1),
  /** The tenant-side `core.channels.key`. The worker re-reads the row itself. */
  channel_key: z.string().min(1),
  created_at: z.string(),
});
export type ChannelEndpoint = z.infer<typeof ChannelEndpointSchema>;

export function endpointKey(provider: string, routeKey: string): string {
  return `${provider}:${routeKey}`;
}

export class ChannelEndpointsRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  /**
   * Resolves one of our addresses to the organisation that owns it.
   *
   * `undefined` rather than a throw: an unrecognised address is the ordinary case for a
   * webhook that is still configured on a provider after a channel was deleted, and
   * ingress answers 200 to it regardless — a provider that receives an error will retry
   * for half an hour and then disable the endpoint for everyone.
   */
  async get(provider: string, routeKey: string): Promise<ChannelEndpoint | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { endpoint_key: endpointKey(provider, routeKey) },
      }),
    );
    if (!result.Item) return undefined;
    return ChannelEndpointSchema.parse(result.Item);
  }

  /**
   * Claims an address for an organisation.
   *
   * A plain `Put`, so re-publishing a channel is idempotent. There is deliberately no
   * conditional guard against another organisation owning the same address: an address is
   * proven by the provider's own signature over it, and two organisations cannot both hold
   * the same WhatsApp number id. A conditional write here would fail closed on a
   * legitimate re-registration and buy nothing.
   */
  async put(entry: {
    provider: string;
    /** OUR address on the provider. */
    routeKey: string;
    organisationId: string;
    tenantId: string;
    channelKey: string;
  }): Promise<ChannelEndpoint> {
    const item: ChannelEndpoint = {
      endpoint_key: endpointKey(entry.provider, entry.routeKey),
      provider: entry.provider,
      organisation_id: entry.organisationId,
      tenant_id: entry.tenantId,
      channel_key: entry.channelKey,
      created_at: new Date().toISOString(),
    };
    await this.client.send(new PutCommand({ TableName: this.tableName, Item: item }));
    return item;
  }

  async delete(provider: string, routeKey: string): Promise<void> {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { endpoint_key: endpointKey(provider, routeKey) },
      }),
    );
  }
}
