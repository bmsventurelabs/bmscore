/**
 * What the egress service holds, and deliberately what it does not.
 *
 * It does not hold: a database pool, a control-plane client, a tenant registry, a queue
 * consumer, or any cached per-tenant state. That is not an omission to be filled in later
 * — statelessness is what keeps this process's blast radius small. It has internet
 * access; the argument that it is safe to have internet access rests entirely on it
 * having nothing else.
 *
 * The caller supplies organisation, operation and arguments. Egress resolves one
 * credential and makes one call.
 */
import {
  SageAdapter,
  XeroAdapter,
  buildRegistry,
  resolveAllowedConnectors,
  type ConnectorAdapter,
} from '@bmscore/connectors';
import { createLogger, isLocalMode, optionalEnv, requireEnv, type Logger } from '@bmscore/shared';
import {
  KmsCredentialCipher,
  LocalCredentialCipher,
  type CredentialCipher,
} from './credentials.js';

export interface EgressContext {
  logger: Logger;
  /** Only the connectors this deployment allows. Empty is a valid, working state. */
  connectors: ConnectorAdapter[];
  /**
   * Seals and opens credentials. Deliberately a *cipher*, not a store — egress can
   * transform a blob it is handed and has no way to find one (§2.28).
   */
  credentials: CredentialCipher;
  /**
   * Verifies reply tickets. The same key `apps/ingress` signs with, injected into both
   * task definitions from one secret at task start — so neither holds a Secrets Manager
   * grant for it, and neither can be given one by accident.
   */
  replyTicketKey: string;
  /** Per-organisation ceiling on outbound messages. See `channel-routes.ts`. */
  outboundLimiter: { take(key: string): boolean };
}

/**
 * A fixed-window limiter, per organisation.
 *
 * Same shape and same trade as `apps/api`'s (§2.23): the counters live in this task's
 * memory, so a tenant's real ceiling is task-count times the number. Stated rather than
 * hidden. This is a backstop against a compromised caller draining data through a genuine
 * conversation, not a product quota — the per-sender limit that shapes normal use lives in
 * the worker, against the tenant's own database, where it can be exact.
 */
class OutboundLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  take(key: string): boolean {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (this.buckets.size > 10_000) this.buckets.clear();
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (bucket.count >= this.limit) return false;
    bucket.count += 1;
    return true;
  }
}

/**
 * The connector *app* credentials, from one place whichever way they arrive.
 *
 * On AWS they come as `CONNECTOR_APP_CREDENTIALS`, a JSON object ECS resolves from
 * Secrets Manager at task start — so a client secret is never in the task definition,
 * which is readable by anyone holding `ecs:DescribeTaskDefinition`.
 *
 * Locally they are ordinary environment variables, because a developer with a Xero
 * sandbox should not need a Secrets Manager entry to use it.
 *
 * Plain variables win where both are set. That ordering is what makes "override one
 * provider while debugging" work without editing a shared secret.
 */
function connectorAppEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const raw = env.CONNECTOR_APP_CREDENTIALS?.trim();
  if (!raw) return env;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Loud, at boot. A malformed secret that fell through to "no adapters" would surface
    // as `resolveAllowedConnectors` complaining about a missing adapter, which points at
    // the allowlist rather than at the secret that is actually wrong.
    throw new Error(
      'CONNECTOR_APP_CREDENTIALS is not valid JSON. It should be an object such as ' +
        '{"XERO_CLIENT_ID":"...","XERO_CLIENT_SECRET":"..."}',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('CONNECTOR_APP_CREDENTIALS must be a JSON object');
  }

  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string') merged[key] = value;
  }
  return { ...merged, ...env };
}

/**
 * Builds every adapter whose credentials are configured.
 *
 * An adapter with no client id is not registered at all, rather than registered and
 * failing on first use. `resolveAllowedConnectors` then refuses at boot if the allowlist
 * names one that was not built — so "allowed but not configured" is a deployment failure
 * with a message naming the connector, not a 500 an agent discovers for us.
 */
function buildAdapters(env: NodeJS.ProcessEnv): ConnectorAdapter[] {
  const adapters: ConnectorAdapter[] = [];

  const xeroClientId = optionalEnv('XERO_CLIENT_ID', '', env);
  const xeroClientSecret = optionalEnv('XERO_CLIENT_SECRET', '', env);
  if (xeroClientId && xeroClientSecret) {
    // Xero gates some scopes per app, and asking for one the app lacks fails the whole
    // authorisation with `invalid_scope` before the consent screen even renders. So the
    // set is configurable rather than assumed.
    const xeroScopes = optionalEnv('XERO_SCOPES', '', env)
      .split(/[,\s]+/)
      .map((scope) => scope.trim())
      .filter(Boolean);
    adapters.push(
      new XeroAdapter({
        clientId: xeroClientId,
        clientSecret: xeroClientSecret,
        ...(xeroScopes.length > 0 ? { scopes: xeroScopes } : {}),
      }),
    );
  }

  const sageClientId = optionalEnv('SAGE_CLIENT_ID', '', env);
  const sageClientSecret = optionalEnv('SAGE_CLIENT_SECRET', '', env);
  if (sageClientId && sageClientSecret) {
    adapters.push(new SageAdapter({ clientId: sageClientId, clientSecret: sageClientSecret }));
  }

  return adapters;
}

export function createContext(rawEnv: NodeJS.ProcessEnv = process.env): EgressContext {
  const logger = createLogger({ service: 'egress' });
  const env = connectorAppEnv(rawEnv);

  // Boot validation, the way `ModelFactory.fromEnv` validates the model allowlist: a
  // typo in CONNECTOR_ALLOWLIST throws here, which ECS surfaces as a failed deployment
  // and a circuit-breaker rollback, rather than as a tool that stops working.
  const connectors = resolveAllowedConnectors(buildRegistry(buildAdapters(env)), env);

  logger.info('egress starting', {
    connectors: connectors.map((adapter) => adapter.descriptor.key),
  });

  return {
    logger,
    connectors,
    credentials: isLocalMode(env)
      ? new LocalCredentialCipher(env)
      : KmsCredentialCipher.fromEnv(env, logger),
    // Required. An empty key would make `verifyReplyTicket` refuse everything, which is
    // the safe direction but presents as "the channel never answers" — so it fails at
    // boot instead, where the cause is legible.
    replyTicketKey: requireEnv('CHANNEL_REPLY_TICKET_KEY', env),
    outboundLimiter: new OutboundLimiter(
      Number(optionalEnv('CHANNEL_OUTBOUND_RATE_LIMIT', '120', env)),
      60_000,
    ),
  };
}
