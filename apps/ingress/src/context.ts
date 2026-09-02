/**
 * What `apps/ingress` holds — and the list is short on purpose.
 *
 * Three capabilities, matching the three IAM grants in `shared-compute-stack.ts`:
 *
 *   - read `secret:bmscore/<stage>/channel/*` — the platform signing secrets;
 *   - read the one `channel-endpoints` control-plane table;
 *   - send to `workflowQueue`.
 *
 * No tenant database, no other control-plane table, no model access, no route out. This
 * is the service most exposed to the public and it is also the one that can do the least,
 * which is not a coincidence — it is the reason the queue is in the path.
 *
 * In particular it must **not** call `grantControlPlaneAccess`: that hands over all ten
 * tables read-write. `tenant-provisioning-stack.ts` names its three tables explicitly for
 * the same reason, and this follows it.
 */
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import {
  ChannelEndpointsRepository,
  createDynamoDocumentClient,
  resolveTableNames,
  type ChannelEndpoint,
} from '@bmscore/control-plane';
import {
  buildChannelRegistry,
  resolveAllowedChannels,
  type ChannelAdapter,
} from '@bmscore/channels';
import type { QueueMessage } from '@bmscore/events';
import { createLogger, isLocalMode, optionalEnv, requireEnv, type Logger } from '@bmscore/shared';

export interface SigningSecrets {
  /** The platform-level secret for a provider, or `undefined` when none is configured. */
  signingSecret(provider: string): Promise<string | undefined>;
}

export interface QueuePublisher {
  send(message: QueueMessage, groupId: string, deduplicationId: string): Promise<void>;
}

export interface EndpointLookup {
  get(provider: string, routeKey: string): Promise<ChannelEndpoint | undefined>;
}

export interface IngressContext {
  logger: Logger;
  adapters: ChannelAdapter[];
  secrets: SigningSecrets;
  endpoints: EndpointLookup;
  queue: QueuePublisher;
  limiter: { take(key: string): boolean };
  /**
   * Signs reply tickets. Shared with `apps/egress`, injected into both task definitions
   * from one secret at task start — so neither holds a Secrets Manager grant for it.
   */
  replyTicketKey: string;
}

/**
 * One platform secret per provider, cached for its lifetime.
 *
 * **Platform-level, not per-tenant.** A Meta app secret and a Slack signing secret are
 * properties of the app, not of the customer — which is exactly why ingress needs no
 * per-tenant secret and can therefore hold no tenant credentials at all.
 *
 * Cached indefinitely rather than with a TTL: a rotation is a deployment, and a
 * Secrets Manager call in front of every webhook would put a network round trip inside
 * Slack's three-second budget.
 */
export class SecretsManagerSigningSecrets implements SigningSecrets {
  private readonly cache = new Map<string, string | undefined>();

  constructor(
    private readonly client: SecretsManagerClient,
    private readonly stage: string,
    private readonly logger?: Logger,
  ) {}

  async signingSecret(provider: string): Promise<string | undefined> {
    const cached = this.cache.get(provider);
    if (cached !== undefined || this.cache.has(provider)) return cached;

    try {
      const result = await this.client.send(
        new GetSecretValueCommand({ SecretId: `bmscore/${this.stage}/channel/${provider}` }),
      );
      const secret = result.SecretString;
      this.cache.set(provider, secret);
      return secret;
    } catch (error) {
      // A missing secret means every request for that provider fails verification, which
      // is the correct failure: an unconfigured provider must refuse, never accept.
      this.logger?.error('no signing secret for channel provider', {
        provider,
        error: (error as Error).message,
      });
      this.cache.set(provider, undefined);
      return undefined;
    }
  }
}

/** Local development: the secret comes from the environment, and only in local mode. */
export class EnvSigningSecrets implements SigningSecrets {
  constructor(private readonly env: NodeJS.ProcessEnv) {
    if (!isLocalMode(env)) {
      throw new Error(
        'EnvSigningSecrets is for local development only and requires ' +
          'BMSCORE_RUNTIME_MODE=local. Deployed ingress tasks read from Secrets Manager.',
      );
    }
  }

  signingSecret(provider: string): Promise<string | undefined> {
    return Promise.resolve(this.env[`CHANNEL_SECRET_${provider.toUpperCase()}`]);
  }
}

class SqsQueuePublisher implements QueuePublisher {
  constructor(
    private readonly client: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async send(message: QueueMessage, groupId: string, deduplicationId: string): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
        MessageGroupId: groupId,
        MessageDeduplicationId: deduplicationId,
      }),
    );
  }
}

/**
 * A fixed-window limiter keyed on **our** address.
 *
 * The same shape as `apps/api`'s `FixedWindowLimiter` and per task for the same reason
 * (§2.23) — but keyed differently, because a webhook carries no token, no tenant and no
 * useful client IP: every request arrives from the ALB on behalf of a provider's own
 * infrastructure. Our address is the only key the sender cannot choose freely, and it is
 * applied *after* signature verification so it cannot be used to lock a tenant out.
 */
class EndpointLimiter {
  private readonly counts = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  take(key: string): boolean {
    const now = Date.now();
    const bucket = this.counts.get(key);

    if (!bucket || bucket.resetAt <= now) {
      // Swept lazily on write, so an idle endpoint's bucket does not outlive its window.
      if (this.counts.size > 10_000) this.counts.clear();
      this.counts.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (bucket.count >= this.limit) return false;
    bucket.count += 1;
    return true;
  }
}

export function createContext(env: NodeJS.ProcessEnv = process.env): IngressContext {
  const logger = createLogger({ service: 'ingress' });
  const stage = optionalEnv('BMSCORE_STAGE', 'dev', env);
  const region = optionalEnv('AWS_REGION', 'af-south-1', env);

  // Boot validation. A typo in CHANNEL_ALLOWLIST, or an attempt to enable an adapter that
  // is written but not shipped, fails the deployment rather than the first webhook.
  const adapters = resolveAllowedChannels(buildChannelRegistry(), env);

  const queueUrl = optionalEnv('WORKFLOW_QUEUE_URL', '', env);
  if (!queueUrl) {
    throw new Error('WORKFLOW_QUEUE_URL is required: ingress exists to enqueue.');
  }

  logger.info('ingress starting', { providers: adapters.map((a) => a.descriptor.key) });

  return {
    logger,
    adapters,
    secrets: isLocalMode(env)
      ? new EnvSigningSecrets(env)
      : new SecretsManagerSigningSecrets(new SecretsManagerClient({ region }), stage, logger),
    endpoints: new ChannelEndpointsRepository(
      createDynamoDocumentClient(env),
      resolveTableNames(env).channelEndpoints,
    ),
    queue: new SqsQueuePublisher(new SQSClient({ region }), queueUrl),
    // Required, not optional. Without it every ticket would be signed with an empty key
    // and egress would refuse every reply — a channel that receives and never answers,
    // which is worse than one that refuses to start.
    replyTicketKey: requireEnv('CHANNEL_REPLY_TICKET_KEY', env),
    limiter: new EndpointLimiter(
      Number(optionalEnv('CHANNEL_ENDPOINT_RATE_LIMIT', '600', env)),
      60_000,
    ),
  };
}
