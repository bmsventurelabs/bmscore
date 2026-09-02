/**
 * The egress HTTP surface for connectors.
 *
 * ## This service authorises nothing, and says so
 *
 * Every route here trusts its caller. That is not an oversight — it is the boundary
 * being drawn honestly. Egress is reachable only from `appSecurityGroup` on port 3000
 * inside the VPC (`network-stack.ts`), it is not behind the ALB, and it has no route from
 * the internet. The permission decision — *may this agent, in this workspace, perform
 * this operation?* — happens in the agent tier where the tenant database is, before the
 * call is made, in `PermissionSet.assertCanUseConnector`.
 *
 * Putting a second, weaker check here would be worse than none: it would look like
 * authorisation, and the real one would eventually be removed because "egress checks it".
 * §1.5 is explicit that every tool invocation verifies tenant, workspace, user, agent and
 * permission — and none of those five facts exists in this process.
 *
 * What egress *does* enforce is the deployment allowlist and the operation's own argument
 * schema, both of which are properties of the connector rather than of the caller.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ConnectorError, requireAllowedConnector, requireOperation } from '@bmscore/connectors';
import type { EgressContext } from './context.js';

const CallSchema = z.object({
  organisationId: z.string().min(1).max(64),
  connector: z.string().min(1).max(64),
  operation: z.string().min(1).max(64),
  args: z.unknown().optional(),
  /**
   * The sealed credential, read from the tenant's database by the caller.
   *
   * Egress has no database and cannot fetch this — which is the point (§2.28). It can
   * only open a blob it is handed, and only for the organisation the blob was sealed
   * against.
   */
  credential: z.string().min(1).max(8192),
});

const AuthorizeSchema = z.object({
  connector: z.string().min(1).max(64),
  state: z.string().min(1).max(512),
  redirectUri: z.string().url(),
});

const ExchangeSchema = z.object({
  organisationId: z.string().min(1).max(64),
  connector: z.string().min(1).max(64),
  code: z.string().min(1).max(4096),
  redirectUri: z.string().url(),
});

export function connectorRoutes(context: EgressContext) {
  return (fastify: FastifyInstance): Promise<void> => {
    /** What this deployment can offer, so the API need not duplicate the allowlist. */
    fastify.get('/connectors', () => ({
      connectors: context.connectors.map((adapter) => ({
        key: adapter.descriptor.key,
        label: adapter.descriptor.label,
        auth: adapter.descriptor.auth,
        operations: adapter.descriptor.operations.map((operation) => ({
          key: operation.key,
          label: operation.label,
          action: operation.action,
          description: operation.description,
        })),
      })),
    }));

    fastify.post('/connectors/authorize-url', (request) => {
      const input = AuthorizeSchema.parse(request.body);
      const adapter = requireAllowedConnector(input.connector, context.connectors);
      return { url: adapter.authorizeUrl(input.state, input.redirectUri) };
    });

    /**
     * Completes the OAuth dance and stores the credential.
     *
     * The response deliberately carries **no token**. The API needs to know that the
     * connection succeeded and what it connected to; it does not need — and must never
     * hold — the access token. See `credentials.ts`.
     */
    fastify.post('/connectors/exchange', async (request) => {
      const input = ExchangeSchema.parse(request.body);
      const adapter = requireAllowedConnector(input.connector, context.connectors);

      const credential = await adapter.exchangeCode(input.code, input.redirectUri);
      const sealed = await context.credentials.seal(
        input.organisationId,
        input.connector,
        credential,
      );

      context.logger.info('connector connected', {
        connector: input.connector,
        organisationId: input.organisationId,
      });

      // The sealed blob goes back for the caller to store. Still no token in this
      // response — the API holds ciphertext it has no key for.
      return {
        connected: true,
        remoteId: credential.remoteId ?? null,
        remoteName: credential.extra?.organisationName ?? null,
        credential: sealed.ciphertext,
        credentialKeyId: sealed.keyId,
      };
    });

    fastify.post('/connectors/call', async (request, reply) => {
      const input = CallSchema.parse(request.body);
      const adapter = requireAllowedConnector(input.connector, context.connectors);
      // Refuses an unknown operation before a credential is read, so a probe for
      // operation names cannot be distinguished from one for an unconnected provider by
      // timing.
      requireOperation(adapter, input.operation);

      const credential = await context.credentials.open(
        input.organisationId,
        input.connector,
        input.credential,
      );

      // Refresh proactively rather than on a 401. A reactive refresh has to replay the
      // request, and a replayed *write* is a duplicate invoice.
      //
      // The re-sealed credential goes back in the *response* rather than being persisted
      // here, because egress cannot persist anything. The caller writes it. Xero rotates
      // the refresh token and invalidates the old one the moment it is used, so a caller
      // that ignores `credential` in the response has permanently disconnected that
      // tenant — which is why the field is always present on a refresh and the callers
      // are the only two places that had to be got right.
      let effective = credential;
      let resealed: { ciphertext: string; keyId: string } | undefined;
      if (credential.expiresAt !== undefined && credential.expiresAt <= Date.now()) {
        effective = await adapter.refresh(credential);
        resealed = await context.credentials.seal(input.organisationId, input.connector, effective);
      }

      try {
        const result = await adapter.call(input.operation, input.args, effective);
        return {
          result,
          ...(resealed ? { credential: resealed.ciphertext, credentialKeyId: resealed.keyId } : {}),
        };
      } catch (error) {
        if (error instanceof ConnectorError) {
          // 502 for a provider fault, 400 for a caller fault. The distinction is the
          // `retryable` flag the adapter already computed, and it is what lets the agent
          // tier tell a user "Xero is down" apart from "that invoice does not exist".
          const status = error.retryable ? 502 : (error.status ?? 400);
          context.logger.warn('connector call failed', {
            connector: input.connector,
            operation: input.operation,
            status,
            retryable: error.retryable,
          });
          return reply.status(status >= 500 ? 502 : 400).send({
            error: { message: error.message, retryable: error.retryable },
          });
        }
        throw error;
      }
    });

    return Promise.resolve();
  };
}
