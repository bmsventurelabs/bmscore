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
import { UnauthorizedError } from '@bmscore/shared';
import type { AuthenticatedUser } from '@bmscore/auth';
import type { AppContext } from '../context.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
  }
  interface FastifyInstance {
    /** Route-level `preHandler` that requires a valid token. */
    requireAuth: (request: FastifyRequest) => Promise<void>;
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
      const user = await context.tokenVerifier.verify(bearerToken(request));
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
