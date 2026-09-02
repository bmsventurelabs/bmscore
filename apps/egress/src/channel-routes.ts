/**
 * Sending a channel reply — the outbound half, which only this service can perform.
 *
 * The worker runs the agent turn and writes the reply into the tenant's database; it has
 * no route to the internet and must never acquire one (§2.28). So the reply arrives here
 * over Cloud Map and leaves through the NAT.
 *
 * ## The credential is per tenant, and that is different from the inbound direction
 *
 * `apps/ingress` verifies with a **platform** secret — a Meta app secret is per app, not
 * per customer — which is why it needs no tenant credential at all. Sending is the
 * reverse: the token is the business's own WhatsApp access token, one per organisation.
 * It lives under `bmscore/<stage>/connector/<organisationId>/channel_<provider>`, inside
 * the one prefix this service is granted and outside the tenant prefix that holds database
 * passwords.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ChannelError,
  WhatsAppSender,
  verifyReplyTicket,
  type ChannelSender,
} from '@bmscore/channels';
import type { EgressContext } from './context.js';

const CredentialSchema = z.object({
  organisationId: z.string().min(1).max(64),
  provider: z.string().min(1).max(32),
  accessToken: z.string().min(1).max(4096),
});

const SendSchema = z.object({
  organisationId: z.string().min(1).max(64),
  provider: z.string().min(1).max(32),
  /** OUR address on the provider — what the reply is sent from. */
  routeKey: z.string().min(1).max(128),
  to: z.string().min(1).max(128),
  text: z.string().min(1).max(4096),
  providerThreadId: z.string().max(128).optional(),
  /**
   * The sealed access token, read from the tenant's database by the worker.
   *
   * Egress has no database and cannot fetch it — that absence is what makes its KMS grant
   * safe (§2.28). It can open a blob it is handed, and only for the organisation that
   * blob was sealed against.
   */
  credential: z.string().min(1).max(8192),
  /**
   * A signed permission to reply to exactly this recipient, minted by `apps/ingress` when
   * it verified the provider's signature over the inbound message.
   *
   * Without it this route is a way *out* of the platform: anything on `appSecurityGroup`
   * could ask egress to send four kilobytes to any phone number on earth, which makes a
   * compromised worker an exfiltration channel. The ticket narrows that to people who
   * demonstrably wrote in first.
   */
  replyTicket: z.string().min(1).max(512),
});

/** Senders live here and nowhere else: they need a route out, and only this service has one. */
const SENDERS: Record<string, ChannelSender> = {
  whatsapp: new WhatsAppSender(),
};

/**
 * The credential path for a channel.
 *
 * Under the connector prefix rather than a fourth one, because the grant is already
 * scoped there and adding a prefix means adding an IAM statement — one more place for the
 * tenant prefix to be reached for by mistake. The `channel_` infix keeps the two kinds of
 * credential distinguishable in the console.
 */
export function channelCredentialName(provider: string): string {
  return `channel_${provider}`;
}

export function channelSendRoutes(context: EgressContext) {
  return (fastify: FastifyInstance): Promise<void> => {
    /**
     * Stores a tenant's outbound credential for a provider.
     *
     * **This one is pasted, not exchanged, and that is a real difference from the OAuth
     * path.** A Xero token never touches `apps/api` because egress performs the code
     * exchange itself (§2.28). A WhatsApp Business access token has no such dance — Meta
     * shows it in a dashboard and a person copies it — so it necessarily arrives through
     * a browser and the API.
     *
     * What is preserved is that nothing *stores* it on the way: the API forwards the
     * request and holds the value for the life of one call. It is written here, into the
     * one prefix egress can reach, and never into the tenant database or a log.
     */
    fastify.put('/channels/credential', async (request) => {
      const input = CredentialSchema.parse(request.body);

      if (!SENDERS[input.provider]) {
        // Refused rather than stored: a credential for a provider that cannot send is a
        // secret with no reader, which is worse than an error.
        throw Object.assign(new Error(`No outbound sender for "${input.provider}"`), {
          statusCode: 400,
        });
      }

      const sealed = await context.credentials.seal(
        input.organisationId,
        channelCredentialName(input.provider),
        { accessToken: input.accessToken },
      );

      context.logger.info('channel credential sealed', {
        provider: input.provider,
        organisationId: input.organisationId,
      });

      // Returned for the caller to store, never persisted here — egress has no database.
      // The API holds ciphertext it has no key for, so the token it forwarded is beyond
      // its reach the moment this response is written.
      return { credential: sealed.ciphertext, credentialKeyId: sealed.keyId };
    });

    fastify.post('/channels/send', async (request, reply) => {
      const input = SendSchema.parse(request.body);

      // Before anything else, and before a credential is opened: this is the check that
      // stops this route being a way out of the platform.
      const ticket = verifyReplyTicket(
        input.replyTicket,
        {
          organisationId: input.organisationId,
          provider: input.provider,
          routeKey: input.routeKey,
          // Re-derived from *this* request, so changing the recipient invalidates the
          // signature. That is the whole mechanism.
          to: input.to,
        },
        context.replyTicketKey,
      );
      if (!ticket.ok) {
        context.logger.warn('reply refused', {
          provider: input.provider,
          organisationId: input.organisationId,
          reason: ticket.reason,
        });
        return reply
          .status(403)
          .send({ error: { message: 'Not authorised to reply to that recipient.' } });
      }

      // A ceiling on how much can leave per organisation, whatever the reason. The ticket
      // bounds *who* may be written to; this bounds *how much*. A compromised worker
      // replying inside a genuine conversation is the residual channel, and this keeps it
      // a trickle rather than a pipe.
      if (!context.outboundLimiter.take(input.organisationId)) {
        context.logger.warn('outbound rate limit reached', {
          organisationId: input.organisationId,
        });
        return reply.status(429).send({ error: { message: 'Too many outbound messages.' } });
      }

      const sender = SENDERS[input.provider];
      if (!sender) {
        return reply
          .status(400)
          .send({ error: { message: `No outbound sender for "${input.provider}"` } });
      }

      const credential = await context.credentials.open(
        input.organisationId,
        channelCredentialName(input.provider),
        input.credential,
      );

      try {
        await sender.send(
          {
            routeKey: input.routeKey,
            to: input.to,
            ...(input.providerThreadId ? { providerThreadId: input.providerThreadId } : {}),
          },
          { text: input.text },
          credential.accessToken,
        );
      } catch (error) {
        if (error instanceof ChannelError) {
          context.logger.warn('channel send failed', {
            provider: input.provider,
            status: error.status,
            retryable: error.retryable,
          });
          // 502 for a provider fault so the worker leaves the message on the queue and
          // SQS redelivers; 400 for one that will never succeed, most often WhatsApp's
          // 24-hour window, where a retry produces the same rejection forever.
          return reply
            .status(error.retryable ? 502 : 400)
            .send({ error: { message: error.message, retryable: error.retryable } });
        }
        throw error;
      }

      return { sent: true };
    });

    return Promise.resolve();
  };
}
