/**
 * Managing API keys.
 *
 * Every route here is guarded by `rejectApiKey`, and that is the load-bearing line in
 * the file: **a key may not manage keys.** A credential that can mint another credential is one
 * that revoking does not contain — revoke it and whatever it created still works. §2.11
 * declines to invent a platform-operator identity as a side effect of a feature; this is
 * the same reasoning one level down.
 *
 * The secret is returned exactly once, by `POST`. Nothing can retrieve it afterwards,
 * because nothing stores it — the table holds a SHA-256, the same design as invitation
 * tokens (§2.17).
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  ApiKeyRoleSchema,
  canAdministerOrganisation,
  createApiKey,
  hasAtLeastRole,
  type ApiKey,
} from '@bmscore/control-plane';
import { ForbiddenError, NotFoundError, newId } from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { rejectApiKey, requireUser } from '../plugins/auth.js';
import { OBSERVABLE_STATUSES } from './organisations.js';

const CreateKeyBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    role: ApiKeyRoleSchema.default('member'),
    /** Days until it expires. Omit for a key that lives until revoked. */
    expires_in_days: z.number().int().min(1).max(3650).optional(),
  })
  .strict();

interface OrgParams {
  organisationId: string;
}
interface KeyParams extends OrgParams {
  apiKeyId: string;
}

export const apiKeyRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    // Authenticated and interactive. The whole point of this file: a key may not manage
    // keys, so the guard is in the route definition rather than repeated in each body.
    const auth = { preHandler: [fastify.requireAuth, rejectApiKey] };
    const base = '/organisations/:organisationId/api-keys';

    fastify.get<{ Params: OrgParams }>(base, auth, async (request) => {
      const user = requireUser(request);
      await requireAdministrator(context, user.userId, request.params.organisationId);

      const keys = await context.controlPlane.apiKeys.listForOrganisation(
        request.params.organisationId,
      );

      const creators = await context.controlPlane.users.batchGet(
        keys.map((key) => key.created_by),
      );

      return {
        api_keys: keys
          .map((key) => toView(key, creators.get(key.created_by)?.display_name ?? null))
          .sort((a, b) => b.created_at.localeCompare(a.created_at)),
      };
    });

    /**
     * Mints a key, and shows the secret once.
     *
     * The role may not exceed the creator's. A key is a delegation of what somebody can
     * already do, not a way to hand a script authority they do not have — an admin
     * minting an owner key would be exactly that, which is why `owner` is not even in
     * the schema.
     */
    fastify.post<{ Params: OrgParams; Body: unknown }>(base, auth, async (request, reply) => {
      const user = requireUser(request);
      const role = await requireAdministrator(context, user.userId, request.params.organisationId);
      const body = CreateKeyBody.parse(request.body);

      if (!hasAtLeastRole(role, body.role)) {
        throw new ForbiddenError('You cannot create a key with more access than you have');
      }

      const now = new Date();
      const minted = createApiKey(newId());

      const key = await context.controlPlane.apiKeys.create({
        organisation_id: request.params.organisationId,
        api_key_id: minted.apiKeyId,
        name: body.name,
        role: body.role,
        token_hash: minted.tokenHash,
        created_by: user.userId,
        created_at: now.toISOString(),
        ...(body.expires_in_days === undefined
          ? {}
          : {
              expires_at: new Date(
                now.getTime() + body.expires_in_days * 24 * 60 * 60_000,
              ).toISOString(),
            }),
      });

      request.log.warn(
        {
          organisation_id: request.params.organisationId,
          api_key_id: key.api_key_id,
          role: key.role,
          user_id: user.userId,
        },
        'api key created',
      );

      return reply.status(201).send({
        api_key: toView(key, null),
        // Once. It is not stored, not logged, and cannot be shown again — which is
        // stated here as well as in the UI, because the request body is the only place
        // it will ever exist outside whoever copies it.
        token: minted.token,
      });
    });

    fastify.delete<{ Params: KeyParams }>(`${base}/:apiKeyId`, auth, async (request, reply) => {
      const user = requireUser(request);
      await requireAdministrator(context, user.userId, request.params.organisationId);

      const key = await context.controlPlane.apiKeys.get(request.params.apiKeyId);
      // The organisation check is not decoration: the table is partitioned by key id, so
      // without it an admin of one organisation could revoke another's key by guessing.
      if (!key || key.organisation_id !== request.params.organisationId) {
        throw new NotFoundError('API key not found');
      }

      await context.controlPlane.apiKeys.revoke({
        apiKeyId: key.api_key_id,
        revokedBy: user.userId,
        now: new Date().toISOString(),
      });

      request.log.warn(
        { organisation_id: request.params.organisationId, api_key_id: key.api_key_id },
        'api key revoked',
      );

      return reply.status(204).send();
    });
  };

async function requireAdministrator(context: AppContext, userId: string, organisationId: string) {
  const { role } = await context.tenantResolver.resolve(userId, organisationId, {
    allowStatuses: OBSERVABLE_STATUSES,
  });
  if (!canAdministerOrganisation(role)) throw new ForbiddenError('Requires admin role');
  return role;
}

/** Never the hash, and obviously never the token. */
function toView(key: ApiKey, creatorName: string | null) {
  return {
    api_key_id: key.api_key_id,
    name: key.name,
    role: key.role,
    created_by: key.created_by,
    created_by_name: creatorName,
    created_at: key.created_at,
    last_used_at: key.last_used_at ?? null,
    expires_at: key.expires_at ?? null,
    revoked: key.revoked_at !== undefined,
  };
}
