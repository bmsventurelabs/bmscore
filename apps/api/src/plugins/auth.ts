/**
 * Authentication plugin.
 *
 * Verifies the bearer token and attaches the caller's identity. It deliberately does
 * *not* decide what that caller may reach — plan.md line 328 requires that a
 * browser-supplied organisation id is never proof of authorization, so the
 * organisation check lives in the tenant plugin, behind the membership lookup.
 */
import fp from 'fastify-plugin';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { ForbiddenError, UnauthorizedError } from '@bmscore/shared';
import type { AuthenticatedUser } from '@bmscore/auth';
import {
  API_KEY_PREFIX,
  apiKeyRefusal,
  hashApiKey,
  parseApiKey,
  shouldTouch,
  type ApiKeyRole,
} from '@bmscore/control-plane';
import type { AppContext } from '../context.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
    /**
     * Set when the caller authenticated with an API key rather than a session.
     *
     * Routes that must not be reachable programmatically check this — see
     * `rejectApiKey`. Absent means an interactive Cognito session, which is what
     * everything in this API assumed until keys existed.
     */
    apiKey?: { apiKeyId: string; organisationId: string; role: ApiKeyRole };
  }
  interface FastifyInstance {
    /** Route-level `preHandler` that requires a valid token. */
    requireAuth: (request: FastifyRequest) => Promise<void>;
  }
}

/**
 * Refuses an API key on a route that must stay interactive.
 *
 * Used on everything that manages credentials or membership. A key that could mint
 * another key, or add a member, is a key that revoking does not contain — the same
 * reasoning §2.11 applies to inventing a platform-operator identity, one level down.
 *
 * A `preHandler` rather than a check inside each handler, so adding it to a route is
 * visible in the route definition rather than buried in its body.
 */
// `async` is load-bearing, not stylistic. Fastify passes `done` as a third argument to
// every hook; a hook that declares fewer than three parameters must return a promise, or
// the chain waits for a `done` that is never called and the request hangs until the
// client times out. A synchronous `void` here stalled every guarded route.
export async function rejectApiKey(request: FastifyRequest): Promise<void> {
  if (request.apiKey) {
    throw new ForbiddenError(
      'This action cannot be performed with an API key. Sign in to do it.',
    );
  }
}

/**
 * The raw access token from the Authorization header.
 *
 * Exported because the self-service Cognito calls behind `/api/me` are authorised by
 * the caller's own token rather than by the task's IAM identity — so a handler
 * genuinely needs the token itself, not only the identity it proved. Re-read from the
 * header rather than stashed on the request: one copy of a credential is enough, and
 * Fastify's logger already redacts this header.
 */
export function accessTokenOf(request: FastifyRequest): string {
  return bearerToken(request);
}

function bearerToken(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (!header) throw new UnauthorizedError('Missing Authorization header');

  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    throw new UnauthorizedError('Expected a Bearer token');
  }
  return token;
}

export const authPlugin = (context: AppContext): FastifyPluginAsync =>
  fp(async (fastify) => {
    fastify.decorateRequest('user', undefined);

    fastify.decorate('requireAuth', async (request: FastifyRequest) => {
      const token = bearerToken(request);

      // Told apart by shape, not by trying one and falling back to the other. A
      // fallback would mean an expired JWT was also attempted as an API key — a
      // database round trip per failed sign-in, and a log line that says the wrong
      // thing about why the request was refused.
      if (token.startsWith(`${API_KEY_PREFIX}_`)) {
        request.user = await authenticateApiKey(context, request, token);
        return;
      }

      const user = await context.tokenVerifier.verify(token);
      request.user = user;
      request.log.debug({ user_id: user.userId }, 'authenticated request');
    });
  });

/** Narrows `request.user` for handlers guarded by `requireAuth`. */
export function requireUser(request: FastifyRequest): AuthenticatedUser {
  if (!request.user) {
    // Reaching here means a route forgot its preHandler — fail loudly rather than
    // silently serving an unauthenticated caller.
    throw new UnauthorizedError('Authentication required');
  }
  return request.user;
}

/**
 * Verifies an API key and returns the identity it acts as.
 *
 * The identity is the **creator's**, not the key's. Every record it writes is attributed
 * to that person and every audit row names them, so "who did this?" stays answerable
 * after the key has been revoked and forgotten — an actor id pointing at a deleted
 * credential would be a dead end in the one place that must not have any.
 *
 * The key's own id is recorded on the request as well, so a log line can say *which*
 * credential a person's action came through.
 */
async function authenticateApiKey(
  context: AppContext,
  request: FastifyRequest,
  token: string,
): Promise<AuthenticatedUser> {
  const parsed = parseApiKey(token);
  // A malformed key costs a regex, not a database round trip.
  if (!parsed) throw new UnauthorizedError('Invalid API key');

  const key = await context.controlPlane.apiKeys.get(parsed.apiKeyId);
  if (!key) throw new UnauthorizedError('Invalid API key');

  // Constant-time-ish by construction: both sides are fixed-length hex digests of the
  // same length, so the comparison leaks nothing an attacker could not already time by
  // the id lookup above.
  if (hashApiKey(token) !== key.token_hash) throw new UnauthorizedError('Invalid API key');

  const refusal = apiKeyRefusal(key);
  if (refusal) throw new UnauthorizedError(refusal);

  request.apiKey = {
    apiKeyId: key.api_key_id,
    organisationId: key.organisation_id,
    role: key.role,
  };

  // At most one write per key per hour — see `shouldTouch`. Deliberately not awaited
  // into the request's critical path, and it swallows its own failures: a key that
  // works but whose bookkeeping write failed is still a key that works.
  if (shouldTouch(key)) {
    void context.controlPlane.apiKeys.touch(key.api_key_id, new Date().toISOString());
  }

  request.log.debug(
    { user_id: key.created_by, api_key_id: key.api_key_id },
    'authenticated request via api key',
  );

  return { userId: key.created_by };
}
