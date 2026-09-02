/**
 * Connecting an organisation to a third-party system, and taking it away again (§2.28).
 *
 * ## Organisation-scoped, not workspace-scoped
 *
 * A Xero connection belongs to the business, not to a department: two workspaces asking
 * the same Xero organisation for the same invoice must not need two authorisations. The
 * *grant* is per agent and therefore per workspace (`agent_connector_permissions`), which
 * is where the workspace boundary belongs — a connection is a capability the organisation
 * holds, and a grant is permission to use it.
 *
 * ## The API never touches a token
 *
 * Every provider call here goes through `apps/egress`. That is not indirection for its own
 * sake: this task carries `appSecurityGroup`, which may open a socket to every tenant
 * Aurora cluster, and it is granted `secret:bmscore/<stage>/tenant/*`, which holds tenant
 * **database passwords**. An access token arriving in this process would put live
 * third-party credentials in the one tier that must never hold both. So egress performs
 * the exchange, egress writes the secret, and what comes back here is the fact of a
 * connection — a remote id and a display name.
 *
 * ## `state` is a row, not a signature
 *
 * The callback is an unauthenticated GET carrying a code somebody else could have
 * obtained. `state` is a random token this platform issued, stored in the tenant database
 * and **deleted on use** — so a replay finds nothing rather than finding a valid
 * signature and a clock-skew argument.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import type { Role } from '@bmscore/control-plane';
import { describeDescriptors, CONNECTOR_DESCRIPTORS, isConnectorKey } from '@bmscore/connectors';
import { BadRequestError, NotFoundError, ServiceUnavailableError } from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { resolveTenant } from '../tenant-access.js';

/** Connecting the business's accounting system is an administrative act. */
const CONNECTOR_ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

interface OrgParams {
  organisationId: string;
}
interface ConnectorParams extends OrgParams {
  connectorKey: string;
}

const CallbackQuery = z.object({
  code: z.string().min(1).max(4096).optional(),
  state: z.string().min(1).max(512),
  error: z.string().max(200).optional(),
});

interface ConnectionRow {
  connector_key: string;
  status: string;
  remote_id: string | null;
  remote_name: string | null;
  connected_by: string | null;
  connected_at: string;
  last_error: string | null;
}

export const connectorRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/connectors';

    /** The catalogue, plus which of them this organisation has actually connected. */
    fastify.get<{ Params: OrgParams }>(base, auth, async (request) => {
      const { runtime } = await resolveTenant(
        context,
        request,
        request.params.organisationId,
        CONNECTOR_ADMIN_ROLES,
      );

      const result = await context.connections.query<ConnectionRow>(
        runtime,
        `SELECT connector_key, status, remote_id, remote_name, connected_by,
                connected_at::text AS connected_at, last_error
           FROM core.connector_connections
          WHERE status <> 'revoked'`,
      );

      const byKey = new Map(result.rows.map((row) => [row.connector_key, row]));

      return {
        connectors: describeDescriptors(CONNECTOR_DESCRIPTORS).map((entry) => {
          const connection = byKey.get(entry.key);
          return {
            ...entry,
            connection: connection
              ? {
                  status: connection.status,
                  remoteId: connection.remote_id,
                  remoteName: connection.remote_name,
                  connectedBy: connection.connected_by,
                  connectedAt: connection.connected_at,
                  lastError: connection.last_error,
                }
              : null,
          };
        }),
      };
    });

    /**
     * Starts the flow: mints a one-time state, asks egress for the provider's consent URL.
     *
     * Returns the URL rather than redirecting, because the caller is `apps/web` acting
     * server-side on a form post — it decides how to send the browser onward.
     */
    fastify.post<{ Params: ConnectorParams; Body: { redirectUri?: string } }>(
      `${base}/:connectorKey/authorize`,
      auth,
      async (request) => {
        const { runtime, actor } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
          CONNECTOR_ADMIN_ROLES,
        );
        const connectorKey = requireConnectorKey(request.params.connectorKey);
        const egress = requireEgress(context);

        const redirectUri = z
          .string()
          .url()
          .parse(request.body?.redirectUri ?? callbackUri(connectorKey));

        // 32 bytes, the same size as an API key or an invitation token (§2.17, §2.24).
        const nonce = randomBytes(32).toString('base64url');
        // The organisation travels in `state`, prefixed to the nonce, because **the
        // redirect URI cannot carry it**: Xero and Sage both require an exact-match
        // registered redirect URI with no wildcards, so an organisation in the path would
        // mean registering one URI per tenant — which does not scale past the first one.
        //
        // The prefix is routing, not authorisation, and nothing rests on it. An
        // organisation id is not a secret (it is in every URL in the product); the
        // unguessable half is the nonce, which is stored server-side in that tenant's own
        // database and deleted on use. A forged prefix reaches a tenant whose database
        // does not contain the nonce, and the route still requires an authenticated admin
        // of that organisation before it looks.
        const state = `${request.params.organisationId}.${nonce}`;

        await context.connections.query(
          runtime,
          `INSERT INTO core.connector_oauth_states (state, connector_key, redirect_uri, created_by)
           VALUES ($1, $2, $3, $4)`,
          [nonce, connectorKey, redirectUri, actor.id],
        );

        const { url } = await egress.authorizeUrl(connectorKey, state, redirectUri);
        return { url };
      },
    );

    /**
     * The provider sends the browser back here.
     *
     * Authenticated like any other route: the person completing a connection is the person
     * who started it, and the `state` row proves the flow is one we issued. Both are
     * required — the state alone would let a signed-in nobody complete an admin's flow,
     * and the session alone would accept a code from anywhere.
     */
    fastify.get<{ Params: { connectorKey: string }; Querystring: Record<string, string> }>(
      `/connectors/:connectorKey/callback`,
      auth,
      async (request) => {
        const connectorKey = requireConnectorKey(request.params.connectorKey);
        const query = CallbackQuery.parse(request.query);

        // The organisation is the prefix of `state`; the nonce is the rest. Split on the
        // first separator only, since base64url can contain neither `.` nor a ULID.
        const separator = query.state.indexOf('.');
        if (separator < 1) throw new BadRequestError('Malformed authorisation state.');
        const organisationId = query.state.slice(0, separator);
        const nonce = query.state.slice(separator + 1);

        // Membership is still resolved server-side and still requires an admin — the
        // state prefix chose which tenant to look in, and this decides whether the caller
        // may act there (§1.3: a browser-supplied organisation id is never authorisation).
        const { runtime, actor } = await resolveTenant(
          context,
          request,
          organisationId,
          CONNECTOR_ADMIN_ROLES,
        );
        const egress = requireEgress(context);

        // Consumed here, before anything else happens, and deleted whether or not the
        // rest succeeds — a state that survived a failed exchange would be replayable.
        const consumed = await context.connections.query<{ redirect_uri: string }>(
          runtime,
          `DELETE FROM core.connector_oauth_states
            WHERE state = $1 AND connector_key = $2 AND expires_at > now()
            RETURNING redirect_uri`,
          [nonce, connectorKey],
        );
        const redirectUri = consumed.rows[0]?.redirect_uri;
        if (!redirectUri) {
          throw new BadRequestError(
            'This authorisation link has expired or has already been used. Start again.',
          );
        }

        // The provider can refuse, and the person needs to be told rather than shown a
        // generic failure — "you declined" and "we are broken" are different problems.
        if (query.error || !query.code) {
          await recordFailure(context, runtime, connectorKey, query.error ?? 'no code returned');
          throw new BadRequestError(
            `${connectorKey} refused the connection: ${query.error ?? 'no code returned'}`,
          );
        }

        const result = await egress.exchange(organisationId, connectorKey, query.code, redirectUri);

        // The sealed credential is stored here, in the tenant's own database. This
        // process holds no KMS grant, so the blob it is writing is opaque to it — the
        // provider token never existed in this tier at all (§2.28).
        await context.connections.query(
          runtime,
          `INSERT INTO core.connector_connections
             (connector_key, status, remote_id, remote_name, connected_by,
              credential_ciphertext, credential_key_id, credential_updated_at)
           VALUES ($1, 'connected', $2, $3, $4, decode($5, 'base64'), $6, now())
           ON CONFLICT (connector_key) WHERE status <> 'revoked'
           DO UPDATE SET status = 'connected',
                         remote_id = EXCLUDED.remote_id,
                         remote_name = EXCLUDED.remote_name,
                         connected_by = EXCLUDED.connected_by,
                         connected_at = now(),
                         credential_ciphertext = EXCLUDED.credential_ciphertext,
                         credential_key_id = EXCLUDED.credential_key_id,
                         credential_updated_at = now(),
                         last_error = NULL,
                         updated_at = now()`,
          [
            connectorKey,
            result.remoteId,
            result.remoteName,
            actor.id,
            result.credential,
            result.credentialKeyId,
          ],
        );

        return { connected: true, remoteName: result.remoteName };
      },
    );

    /**
     * Revokes the connection.
     *
     * The row is marked rather than deleted, so the audit trail keeps who connected what
     * and when — the same reasoning as §2.20's tombstones and §2.25's pseudonymised
     * actors. Agent grants are left alone deliberately: re-connecting must not silently
     * re-arm every agent that was granted an operation months ago, so a revoked connection
     * makes those grants inert while a re-connection is a separate, visible act.
     */
    fastify.delete<{ Params: ConnectorParams }>(`${base}/:connectorKey`, auth, async (request) => {
      const { runtime } = await resolveTenant(
        context,
        request,
        request.params.organisationId,
        CONNECTOR_ADMIN_ROLES,
      );
      const connectorKey = requireConnectorKey(request.params.connectorKey);

      // The ciphertext is destroyed, not merely marked. A revoked connection that kept
      // its blob would still be usable by anything that could reach egress, which is what
      // "revoked" is supposed to stop. The row survives for the audit trail (§2.20's
      // tombstone reasoning); the credential does not.
      const result = await context.connections.query(
        runtime,
        `UPDATE core.connector_connections
            SET status = 'revoked', revoked_at = now(), updated_at = now(),
                credential_ciphertext = NULL, credential_key_id = NULL
          WHERE connector_key = $1 AND status <> 'revoked'`,
        [connectorKey],
      );
      if (result.rowCount === 0) throw new NotFoundError(`No ${connectorKey} connection to revoke`);

      return { revoked: true };
    });
  };

/**
 * Validated at the route boundary, exactly once — the `TEMPLATE_KEYS` idiom.
 *
 * A connector key reaches SQL and a secret path, so a string off the wire becomes a
 * `ConnectorKey` here or not at all.
 */
function requireConnectorKey(value: string): string {
  if (!isConnectorKey(value)) throw new NotFoundError(`No such connector: "${value}"`);
  return value;
}

function requireEgress(context: AppContext) {
  if (!context.egress) {
    throw new ServiceUnavailableError(
      'Connectors are not enabled in this deployment (EGRESS_BASE_URL is not configured).',
    );
  }
  return context.egress;
}

/**
 * The one URL a provider is told to send the browser back to.
 *
 * **Fixed, and carrying no organisation.** Xero and Sage both require the redirect URI to
 * match a value registered on the app *exactly* — no wildcards, no path parameters — so a
 * per-tenant URI would mean editing the provider's app registration every time somebody
 * signs up. The organisation travels in `state` instead, which is what `state` is for.
 *
 * One per connector rather than one for all of them, because the provider's registration
 * screen lists them and a shared path would make "which app is this?" a question the log
 * has to answer.
 */
export function callbackUri(connectorKey: string): string {
  // `APP_URL` — the **browser's** origin, not this service's.
  //
  // The provider redirects a browser here, and the browser's credential is an httpOnly
  // cookie held by `apps/web`; this API authenticates with `Authorization: Bearer` and a
  // redirect carries no such header. So the redirect URI points at a route handler in
  // web, which holds the session and calls this service server-side. Pointing it at the
  // API would 401 on every consent, every time.
  const base = process.env.APP_URL ?? 'http://localhost:5173';
  return `${base.replace(/\/$/, '')}/connectors/${connectorKey}/callback`;
}

async function recordFailure(
  context: AppContext,
  runtime: Parameters<AppContext['connections']['query']>[0],
  connectorKey: string,
  message: string,
): Promise<void> {
  await context.connections.query(
    runtime,
    `UPDATE core.connector_connections
        SET status = 'error', last_error = $2, updated_at = now()
      WHERE connector_key = $1 AND status <> 'revoked'`,
    [connectorKey, message.slice(0, 500)],
  );
}
