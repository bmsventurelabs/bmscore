/**
 * Creating, publishing and revoking a channel (§2.29).
 *
 * ## A channel is a new caller of an existing agent
 *
 * It is not a new kind of agent and it has no grant axis of its own. The actor for
 * everything a channel causes is `{ type: 'channel', id: 'channel:<key>' }`, so a
 * channel's reach is exactly its agent's reach — no more, and never less than nothing.
 *
 * That is what makes `public` and `linked` have **identical blast radius**. The
 * difference between them is who may spend the tenant's tokens, not what the agent may do.
 *
 * ## The publish gate
 *
 * Which leaves one real risk: an admin publishes a channel without noticing that the
 * agent behind it can update records or write to Xero. So publishing requires the caller
 * to acknowledge that agent's *current* grants — the response to `GET .../publish-preview`
 * lists them, and `POST .../publish` will not accept an acknowledgement that does not
 * match what is granted now. Adding a grant after publishing therefore un-acknowledges
 * the channel rather than silently widening it.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { Role } from '@bmscore/control-plane';
import { buildChannelRegistry, describeChannels, isChannelProvider } from '@bmscore/channels';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
} from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { resolveWorkspace } from '../tenant-access.js';

/** Same bar as defining an agent: this decides who can reach one. */
const CHANNEL_ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

interface WorkspaceParams {
  organisationId: string;
  workspaceKey: string;
}
interface ChannelParams extends WorkspaceParams {
  channelKey: string;
}

const CreateChannelSchema = z
  .object({
    name: z.string().min(1).max(120),
    provider: z.string().min(1).max(32),
    routeKey: z.string().min(1).max(128),
    agentKey: z.string().min(1).max(64),
    admissionPolicy: z.enum(['linked', 'public']).default('linked'),
    contactCollection: z.string().max(64).optional(),
    contactField: z.string().max(64).optional(),
    perSenderHourlyLimit: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

const CredentialSchema = z
  .object({
    accessToken: z.string().min(1).max(4096),
  })
  .strict();

const PublishSchema = z
  .object({
    /** From `publish-preview`. Refused if the agent's grants have changed since. */
    grantsFingerprint: z.string().min(1).max(128),
  })
  .strict();

interface ChannelRow {
  id: string;
  key: string;
  name: string;
  provider: string;
  route_key: string;
  agent_key: string;
  admission_policy: string;
  published_at: string | null;
  grants_acknowledged_at: string | null;
  per_sender_hourly_limit: number;
  created_at: string;
}

const SELECT_CHANNELS = `
  SELECT c.id::text AS id, c.key, c.name, c.provider, c.route_key,
         a.key AS agent_key, c.admission_policy,
         c.published_at::text AS published_at,
         c.grants_acknowledged_at::text AS grants_acknowledged_at,
         c.per_sender_hourly_limit,
         c.created_at::text AS created_at
    FROM core.channels c
    JOIN core.agents a ON a.id = c.agent_id
`;

export const channelRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/workspaces/:workspaceKey/channels';

    /** Which providers exist and which actually ship. Rendered honestly, never greyed out. */
    fastify.get('/channel-providers', auth, () => ({
      providers: describeChannels(buildChannelRegistry()),
    }));

    fastify.get<{ Params: WorkspaceParams }>(base, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        CHANNEL_ADMIN_ROLES,
      );
      const result = await context.connections.query<ChannelRow>(
        scope.runtime,
        `${SELECT_CHANNELS} WHERE c.workspace_id = $1 ORDER BY c.name`,
        [scope.workspaceId],
      );
      return { channels: result.rows.map(toChannelView) };
    });

    fastify.post<{ Params: WorkspaceParams }>(base, auth, async (request) => {
      const { scope, mutation } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        CHANNEL_ADMIN_ROLES,
      );
      const input = CreateChannelSchema.parse(request.body);

      if (!isChannelProvider(input.provider)) {
        throw new NotFoundError(`No such channel provider: "${input.provider}"`);
      }
      const adapter = buildChannelRegistry().get(input.provider);
      // An adapter that is written but not shipped cannot be used, and says why. The
      // allowlist refuses the same thing at boot; this refuses it at the point somebody
      // would actually try.
      if (!adapter?.descriptor.available) {
        throw new BadRequestError(
          `The ${input.provider} adapter is written but not shipped: it has never been ` +
            `verified end to end against a real account, and a signature check cannot be ` +
            `proven against a stub.`,
        );
      }

      const agent = await context.connections.query<{ id: string }>(
        scope.runtime,
        // Workspace-scoped, so a channel cannot be pointed at another department's agent.
        `SELECT id::text AS id FROM core.agents WHERE key = $1 AND workspace_id = $2`,
        [input.agentKey, scope.workspaceId],
      );
      const agentId = agent.rows[0]?.id;
      if (!agentId) throw new NotFoundError(`No such agent: "${input.agentKey}"`);

      const contact = await resolveContactField(context, scope, input);
      const key = `chan_${createHash('sha256').update(`${input.provider}:${input.routeKey}`).digest('hex').slice(0, 12)}`;

      try {
        await context.connections.query(
          scope.runtime,
          `INSERT INTO core.channels
             (workspace_id, key, name, provider, route_key, agent_id, admission_policy,
              contact_collection_id, contact_field_id, per_sender_hourly_limit, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, 20), $11)`,
          [
            scope.workspaceId,
            key,
            input.name,
            input.provider,
            input.routeKey,
            Number(agentId),
            input.admissionPolicy,
            contact?.collectionId ?? null,
            contact?.fieldId ?? null,
            input.perSenderHourlyLimit ?? null,
            mutation.actor.id,
          ],
        );
      } catch (error) {
        // `UNIQUE (provider, route_key)`: two channels claiming one WhatsApp number would
        // make routing ambiguous, and the control-plane row can only point at one.
        if ((error as { code?: string }).code === '23505') {
          throw new ConflictError(`Another channel already uses that ${input.provider} address.`);
        }
        throw error;
      }

      return getChannel(context, scope, key);
    });

    /**
     * What an admin is being asked to acknowledge before making a channel live.
     *
     * All three grant axes, because all three are reachable from a message. The
     * fingerprint is over the same list, so an acknowledgement cannot outlive the grants
     * it was given for.
     */
    fastify.get<{ Params: ChannelParams }>(
      `${base}/:channelKey/publish-preview`,
      auth,
      async (request) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          CHANNEL_ADMIN_ROLES,
        );
        const channel = await requireChannel(context, scope, request.params.channelKey);
        const agent = await context.agents.getAgent(scope, channel.agent_key);
        const grants = describeGrants(agent);

        return {
          channel: toChannelView(channel),
          agentKey: channel.agent_key,
          agentName: agent.name,
          grants,
          grantsFingerprint: fingerprint(grants),
          // Said plainly, because it is the thing people get wrong about channels.
          note:
            'Anyone who can reach this address will be able to use everything listed ' +
            'above, through this agent. A linked channel limits who may start a ' +
            'conversation; it does not limit what the agent can do once one starts.',
        };
      },
    );

    fastify.post<{ Params: ChannelParams }>(
      `${base}/:channelKey/publish`,
      auth,
      async (request) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          CHANNEL_ADMIN_ROLES,
        );
        const input = PublishSchema.parse(request.body);
        const channel = await requireChannel(context, scope, request.params.channelKey);
        const agent = await context.agents.getAgent(scope, channel.agent_key);

        if (!agent.published) {
          throw new ConflictError(
            `Agent "${channel.agent_key}" is not published, so it cannot answer a channel.`,
          );
        }

        // The gate. A stale fingerprint means somebody widened the agent's grants between
        // reading the preview and confirming it — which is exactly the case this exists for.
        if (fingerprint(describeGrants(agent)) !== input.grantsFingerprint) {
          throw new ConflictError(
            "This agent's permissions have changed since you reviewed them. Review them again " +
              'before publishing.',
          );
        }

        await context.connections.query(
          scope.runtime,
          `UPDATE core.channels
            SET published_at = now(), grants_acknowledged_at = now(),
                grants_acknowledged_by = $2, updated_at = now()
          WHERE id = $1`,
          [Number(channel.id), mutation.actor.id],
        );

        // The control-plane row is written last, and only on publish. Until it exists,
        // `apps/ingress` has nowhere to route a message — so an unpublished channel is
        // unreachable at the edge as well as refused in the worker.
        await context.controlPlane.channelEndpoints.put({
          provider: channel.provider,
          routeKey: channel.route_key,
          organisationId: request.params.organisationId,
          tenantId: scope.runtime.tenantId,
          channelKey: channel.key,
        });

        return getChannel(context, scope, channel.key);
      },
    );

    /**
     * Stores the outbound access token for a channel's provider.
     *
     * **The one credential that passes through this tier**, and the exception is worth
     * naming rather than leaving as an inconsistency with §2.28. A Xero token never
     * reaches the API because egress performs the OAuth exchange itself. Meta issues a
     * WhatsApp Business access token in a dashboard for a person to copy, so there is no
     * exchange to move — it necessarily arrives through a browser and this route.
     *
     * What is preserved is that nothing here stores it: the value is forwarded to egress,
     * which writes it into the one secret prefix it can reach, and this process holds it
     * for the life of one request. It never reaches the tenant database, and it never
     * reaches a log: Fastify does not log request bodies, and `app.ts` redacts `req.body`
     * explicitly so that stays true if body logging is ever switched on.
     *
     * Organisation-scoped despite living under a workspace path, because the token is the
     * business's WhatsApp account rather than a department's.
     */
    fastify.put<{ Params: ChannelParams }>(
      `${base}/:channelKey/credential`,
      auth,
      async (request) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          CHANNEL_ADMIN_ROLES,
        );
        if (!context.egress) {
          throw new ServiceUnavailableError(
            'Channels are not enabled in this deployment (EGRESS_BASE_URL is not configured).',
          );
        }
        const channel = await requireChannel(context, scope, request.params.channelKey);
        const input = CredentialSchema.parse(request.body);

        const sealed = await context.egress.sealChannelCredential(
          request.params.organisationId,
          channel.provider,
          input.accessToken,
        );

        // Stored as ciphertext in the tenant's own database. This process has no KMS
        // grant, so what it writes is opaque to it — the token it forwarded a moment ago
        // is now beyond its reach (§2.28).
        await context.connections.query(
          scope.runtime,
          `INSERT INTO core.channel_credentials
             (provider, credential_ciphertext, credential_key_id, updated_by)
           VALUES ($1, decode($2, 'base64'), $3, $4)
           ON CONFLICT (provider) DO UPDATE
             SET credential_ciphertext = EXCLUDED.credential_ciphertext,
                 credential_key_id = EXCLUDED.credential_key_id,
                 updated_by = EXCLUDED.updated_by,
                 updated_at = now()`,
          [channel.provider, sealed.credential, sealed.credentialKeyId, mutation.actor.id],
        );

        return { stored: true };
      },
    );

    fastify.delete<{ Params: ChannelParams }>(`${base}/:channelKey`, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        CHANNEL_ADMIN_ROLES,
      );
      const channel = await requireChannel(context, scope, request.params.channelKey);

      // The endpoint row first. If this succeeds and the delete below fails, the channel
      // is unreachable but present — recoverable. The other order leaves a live endpoint
      // pointing at a channel that no longer exists.
      await context.controlPlane.channelEndpoints.delete(channel.provider, channel.route_key);
      await context.connections.query(scope.runtime, `DELETE FROM core.channels WHERE id = $1`, [
        Number(channel.id),
      ]);

      return { deleted: true };
    });
  };

type Scope = Awaited<ReturnType<typeof resolveWorkspace>>['scope'];

interface GrantSummary {
  collections: string[];
  workflows: string[];
  connectors: string[];
  writes: boolean;
}

/** All three axes, because all three are reachable from a message on a public channel. */
function describeGrants(agent: {
  permissions: {
    collectionKey: string;
    canRead: boolean;
    canCreate: boolean;
    canUpdate: boolean;
    canDelete: boolean;
  }[];
  workflows: { workflowKey: string; canStart: boolean }[];
  connectors: { connectorKey: string; operationKey: string; action: string }[];
}): GrantSummary {
  const collections = agent.permissions.map((grant) => {
    const actions = (['canRead', 'canCreate', 'canUpdate', 'canDelete'] as const)
      .filter((action) => grant[action])
      .map((action) => action.replace('can', '').toLowerCase());
    return `${grant.collectionKey}:${actions.join('/')}`;
  });
  const workflows = agent.workflows.filter((g) => g.canStart).map((g) => g.workflowKey);
  const connectors = agent.connectors.map((g) => `${g.connectorKey}.${g.operationKey}:${g.action}`);

  return {
    collections: collections.sort(),
    workflows: workflows.sort(),
    connectors: connectors.sort(),
    writes:
      agent.permissions.some((g) => g.canCreate || g.canUpdate || g.canDelete) ||
      workflows.length > 0 ||
      agent.connectors.some((g) => g.action === 'write'),
  };
}

/** Stable across orderings, so a re-read of the same grants produces the same value. */
function fingerprint(grants: GrantSummary): string {
  return createHash('sha256')
    .update(JSON.stringify([grants.collections, grants.workflows, grants.connectors]))
    .digest('hex')
    .slice(0, 32);
}

async function resolveContactField(
  context: AppContext,
  scope: Scope,
  input: { admissionPolicy: string; contactCollection?: string; contactField?: string },
): Promise<{ collectionId: number; fieldId: number } | null> {
  if (!input.contactCollection || !input.contactField) return null;

  const result = await context.connections.query<{ collection_id: string; field_id: string }>(
    scope.runtime,
    `SELECT c.id::text AS collection_id, f.id::text AS field_id
       FROM core.collections c
       JOIN core.fields f ON f.collection_id = c.id
      WHERE c.key = $1 AND f.key = $2 AND c.workspace_id = $3
        AND c.deleted_at IS NULL AND f.deleted_at IS NULL`,
    [input.contactCollection, input.contactField, scope.workspaceId],
  );
  const row = result.rows[0];
  if (!row) {
    throw new NotFoundError(
      `No field "${input.contactField}" on collection "${input.contactCollection}"`,
    );
  }
  return { collectionId: Number(row.collection_id), fieldId: Number(row.field_id) };
}

async function requireChannel(
  context: AppContext,
  scope: Scope,
  channelKey: string,
): Promise<ChannelRow> {
  const result = await context.connections.query<ChannelRow>(
    scope.runtime,
    `${SELECT_CHANNELS} WHERE c.key = $1 AND c.workspace_id = $2`,
    [channelKey, scope.workspaceId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError(`No such channel: "${channelKey}"`);
  return row;
}

async function getChannel(context: AppContext, scope: Scope, channelKey: string) {
  return { channel: toChannelView(await requireChannel(context, scope, channelKey)) };
}

function toChannelView(row: ChannelRow) {
  return {
    key: row.key,
    name: row.name,
    provider: row.provider,
    routeKey: row.route_key,
    agentKey: row.agent_key,
    admissionPolicy: row.admission_policy,
    publishedAt: row.published_at,
    grantsAcknowledgedAt: row.grants_acknowledged_at,
    perSenderHourlyLimit: row.per_sender_hourly_limit,
    createdAt: row.created_at,
  };
}
