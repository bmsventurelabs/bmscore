/**
 * Rate limiting, security headers and body caps.
 *
 * `app.ts` registered CORS, auth, error handling and routes, and nothing else. These are
 * the three things a public API needs that it did not have.
 *
 * ## The rate limiter is per task, and that is stated rather than hidden
 *
 * The counters live in this process's memory. With `SIZING.apiMinTasks` at two, a tenant's
 * effective limit is therefore **twice** the number configured here, and more while
 * autoscaling is up. That is a real property of this implementation, not an accident:
 *
 *   - A shared counter needs a shared store. §4 excludes Redis "unless an actual measured
 *     requirement justifies them", and abuse of an authenticated per-tenant API by its own
 *     customers is not that requirement — the limiter exists to stop a runaway script and
 *     a misconfigured integration, and 2× a generous limit stops both.
 *   - DynamoDB could hold the counters. It would add a round trip to *every request* in
 *     the platform to bound a case that has never occurred, which is a poor trade.
 *
 * If a measured need appears — and `TenantExecutionPolicy` is the mechanism that would
 * measure it — the store is the seam to replace, not the plugin.
 *
 * A fixed window rather than a sliding one, with the honest consequence: a caller can
 * spend a full window at the end of one and a full window at the start of the next,
 * making a short burst of 2× possible. Sliding-window accounting removes that and costs
 * either a per-request timestamp list (memory) or a second counter (complexity), neither
 * of which buys anything against the failure modes above.
 */
import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { numberEnv, optionalEnv } from '@bmscore/shared';

export interface HardeningOptions {
  env?: NodeJS.ProcessEnv;
}

/** One caller's spend inside the current window. */
interface Bucket {
  count: number;
  /** Epoch ms at which the window ends and the count resets. */
  resetAt: number;
}

/**
 * Two limits, deliberately different in kind.
 *
 * **Per user** is the tight one — it bounds a single runaway browser tab or script.
 * **Per tenant** is the loose one, and it is what stops one organisation's traffic
 * degrading the shared API tasks for everybody else; it is the request-path sibling of
 * `TenantExecutionPolicy`, which does the same job for runs.
 *
 * An unauthenticated request is keyed by IP and limited hardest, because the only
 * unauthenticated routes are `/health` and the invitation preview — neither of which
 * anybody has a reason to call in volume.
 */
const DEFAULTS = {
  windowMs: 60_000,
  perUser: 300,
  perTenant: 3_000,
  perIp: 60,
};

class FixedWindowLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private lastSweep = Date.now();

  constructor(private readonly windowMs: number) {}

  /** Returns what is left, or `null` when the caller is over. */
  take(key: string, limit: number, now: number): { remaining: number; resetAt: number } | null {
    this.sweep(now);

    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      const bucket = { count: 1, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
      return { remaining: limit - 1, resetAt: bucket.resetAt };
    }

    if (existing.count >= limit) return null;

    existing.count += 1;
    return { remaining: limit - existing.count, resetAt: existing.resetAt };
  }

  /**
   * Drops expired buckets, at most once per window.
   *
   * Without this the map is a slow memory leak keyed by every user id that has ever
   * called — which on a long-lived API task is unbounded. Sweeping on write rather than
   * on a timer means an idle process holds nothing open and ECS draining does not wait.
   */
  private sweep(now: number): void {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}

/**
 * Headers this API sets on every response.
 *
 * A JSON API behind CloudFront, not a website — so this is deliberately shorter than
 * what a helmet-style default would set. Each one is here because it does something for
 * *this* surface:
 *
 *   `nosniff` — a JSON body a browser decides to treat as HTML is an XSS vector, and
 *   this is the header that stops the guessing.
 *
 *   `DENY` framing — nothing in this API is meant to be embedded, and clickjacking a
 *   JSON endpoint is not a thing, but the header costs nothing and the API and web app
 *   share a distribution.
 *
 *   `no-referrer` — request URLs contain organisation ids and, on the invitation preview,
 *   a token. None of that should travel in a `Referer` to anywhere.
 *
 *   `no-store` — every response here is per-tenant authenticated data. A shared cache in
 *   front of it holding one tenant's response and serving it to another is the worst bug
 *   this platform could have, and this is the header that forbids it.
 *
 * HSTS is deliberately **absent**: TLS terminates at CloudFront and the ALB listens on
 * plain HTTP, so this process is not the thing that knows whether the connection was
 * secure. Setting it here would be a claim made by the wrong component.
 */
const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

export const hardeningPlugin = (options: HardeningOptions = {}): FastifyPluginAsync =>
  fp(async (fastify: FastifyInstance) => {
    const env = options.env ?? process.env;

    const windowMs = numberEnv('RATE_LIMIT_WINDOW_MS', DEFAULTS.windowMs, env);
    const perUser = numberEnv('RATE_LIMIT_PER_USER', DEFAULTS.perUser, env);
    const perTenant = numberEnv('RATE_LIMIT_PER_TENANT', DEFAULTS.perTenant, env);
    const perIp = numberEnv('RATE_LIMIT_PER_IP', DEFAULTS.perIp, env);
    const enabled = optionalEnv('RATE_LIMIT_ENABLED', 'true', env) !== 'false';

    const limiter = new FixedWindowLimiter(windowMs);

    fastify.addHook('onSend', async (_request, reply, payload) => {
      for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
        void reply.header(header, value);
      }
      return payload;
    });

    if (!enabled) {
      fastify.log.warn('rate limiting is disabled');
      return;
    }

    /**
     * `onRequest`, before body parsing and before auth.
     *
     * Deliberately the earliest hook: a caller being refused should not cost a JSON parse
     * of a 1 MB body, and refusing after authentication would mean every rejected request
     * still verified a JWT. The cost is that the tenant key is only available for
     * requests whose URL names an organisation, which is every route that matters.
     */
    fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
      if (request.url === '/health' || request.url === '/health/ready') return;

      const now = Date.now();
      const organisationId = organisationOf(request.url);

      // The user is not yet known — auth has not run — so the *token* stands in for
      // them. It is per-session rather than per-person, which for the purpose of
      // stopping a runaway loop is the same thing, and it needs no verification to key
      // on. Truncated because a full JWT as a map key is 800 bytes per entry.
      const token = bearerFingerprint(request.headers.authorization);

      const checks: { key: string; limit: number; scope: string }[] = token
        ? [
            { key: `u:${token}`, limit: perUser, scope: 'user' },
            ...(organisationId
              ? [{ key: `t:${organisationId}`, limit: perTenant, scope: 'tenant' }]
              : []),
          ]
        : [{ key: `i:${request.ip}`, limit: perIp, scope: 'ip' }];

      for (const check of checks) {
        const result = limiter.take(check.key, check.limit, now);
        if (result === null) {
          const retryAfter = Math.max(1, Math.ceil((windowMs - (now % windowMs)) / 1000));

          request.log.warn(
            { scope: check.scope, organisation_id: organisationId, url: request.url },
            'rate limit exceeded',
          );

          return reply
            .status(429)
            .header('retry-after', String(retryAfter))
            .send({
              error: {
                code: 'rate_limited',
                message:
                  check.scope === 'tenant'
                    ? 'This organisation is making too many requests. Slow down and try again shortly.'
                    : 'Too many requests. Slow down and try again shortly.',
              },
            });
        }

        void reply.header('x-ratelimit-remaining', String(result.remaining));
      }
    });

    fastify.decorate('rateLimiterSize', () => limiter.size);
  });

/**
 * The organisation id from a URL, or `undefined`.
 *
 * String matching rather than route params, because `onRequest` runs before Fastify has
 * matched a route. The id shape is fixed — 26 lowercase base32 characters — so this
 * cannot accidentally key on a workspace key or a collection key that happens to sit in
 * the same position.
 */
function organisationOf(url: string): string | undefined {
  const match = /\/organisations\/([0-9a-z]{26})(?:[/?]|$)/.exec(url);
  return match?.[1];
}

/**
 * A short, stable key for a bearer token, without keeping the token.
 *
 * The last 32 characters of a JWT are part of its signature: unique per token, useless
 * on their own, and short enough to be a map key. Storing the whole token as a key would
 * put every live credential in a long-lived in-memory map, which is a thing worth not
 * doing even inside a process that has just seen them all anyway.
 */
function bearerFingerprint(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return undefined;
  return token.slice(-32);
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Test seam: how many buckets the limiter is holding. */
    rateLimiterSize: () => number;
  }
}
