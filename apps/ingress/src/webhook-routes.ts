/**
 * The webhook endpoint: verify, resolve, enqueue, 200. Nothing else.
 *
 * ## Why this service does so little
 *
 * **Slack's three-second acknowledgement deadline is the architectural driver.** Slack
 * disables an endpoint that repeatedly fails to ack in time. An agent turn takes seconds.
 * So the work cannot happen here — and once the work is on a queue, everything else about
 * this service follows: it needs no tenant database, no agent, no model access, and
 * therefore holds three IAM grants and nothing more.
 *
 * That is why it can sit in the isolated subnets on `appSecurityGroup` with no route out.
 * It is the part of the platform most exposed to the public, and it is also the part that
 * can do the least.
 *
 * ## The order below is the security design
 *
 *   1. **Raw body first.** Captured before any JSON parse, because re-serialising changes
 *      the bytes and therefore the HMAC. This is enforced by the content-type parser in
 *      `app.ts`, not by convention here.
 *   2. **Handshake before verify**, for a narrow reason: Meta's subscription GET is not
 *      signed, so requiring a signature would make it impossible to ever register the
 *      endpoint. It carries no body and can cause nothing.
 *   3. **Verify before anything is read from the body.** The signature is the only thing
 *      between a stranger and the ability to speak to a business's agent as one of its
 *      customers.
 *   4. **Route on our address**, never the sender's (§2.29).
 *   5. **Enqueue and return 200**, without deciding whether the sender may be answered —
 *      that is a tenant-database question and this service has no tenant database.
 *
 * ## Everything answers 200, including refusals
 *
 * A provider that receives an error retries for half an hour and then disables the
 * endpoint — for every tenant on it, not just the one whose message failed. So an unknown
 * address, an unparseable envelope and a message we choose not to act on all return 200.
 * The one exception is a bad signature, which returns 401: that is not a provider retrying,
 * it is somebody who should be told no.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { messageDeduplicationId, messageGroupId, type ChannelMessage } from '@bmscore/events';
import { mintReplyTicket } from '@bmscore/channels';
import { createHash } from 'node:crypto';
import type { IngressContext } from './context.js';

/** Set by the content-type parser in `app.ts`, before any JSON is produced. */
declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

/**
 * Every header any adapter signs with, for diagnostics only.
 *
 * Used to tell "the provider sent no signature" apart from "the signature was wrong" in
 * the log. Deliberately not used to *choose* a verification path — that stays the
 * adapter's decision, so a provider added later cannot be verified by whichever header
 * happens to appear.
 */
const SIGNATURE_HEADERS = [
  'x-hub-signature-256',
  'x-slack-signature',
  'x-telegram-bot-api-secret-token',
] as const;

export function webhookRoutes(context: IngressContext) {
  return (fastify: FastifyInstance): Promise<void> => {
    fastify.get('/health', () => ({
      status: 'ok',
      providers: context.adapters.map((adapter) => adapter.descriptor.key),
    }));

    // GET and POST on the same path: Meta verifies over GET, Slack over POST, and both
    // deliver messages over POST.
    for (const method of ['get', 'post'] as const) {
      fastify[method]<{ Params: { provider: string } }>(
        '/webhooks/:provider',
        async (request, reply) => {
          const adapter = context.adapters.find(
            (candidate) => candidate.descriptor.key === request.params.provider,
          );
          // An unconfigured provider is 404 rather than 200: nobody is retrying this, and
          // a silent 200 on a misconfigured URL is how a channel appears to work for a
          // week without delivering anything.
          if (!adapter) return reply.status(404).send({ error: 'Unknown channel provider' });

          const handshake = adapter.handshake({
            method: method === 'get' ? 'GET' : 'POST',
            query: request.query as Record<string, string | undefined>,
            body: request.body,
          });
          if (handshake) {
            return reply
              .status(handshake.status)
              .header('content-type', handshake.contentType)
              .send(handshake.body);
          }

          const secret = await context.secrets.signingSecret(adapter.descriptor.key);
          const raw = request.rawBody ?? Buffer.alloc(0);
          const headers = request.headers as Record<string, string | undefined>;

          if (!secret || !adapter.verify(raw, headers, secret)) {
            // The *response* stays a bare 401 — a caller learns only that it failed. The
            // log says which of the three it was, because an operator staring at
            // "rejected" has no way to tell a missing secret from a wrong one from a
            // provider that sent no signature at all, and those have completely different
            // fixes. None of these fields is the secret or the signature.
            request.log.warn(
              {
                provider: adapter.descriptor.key,
                reason: !secret
                  ? 'no signing secret configured for this provider'
                  : !SIGNATURE_HEADERS.some((header) => headers[header])
                    ? 'request carried no signature header'
                    : 'signature did not match the configured secret',
                signature_headers_present: SIGNATURE_HEADERS.filter((h) => headers[h]),
                body_bytes: raw.length,
              },
              'rejected unsigned webhook',
            );
            return reply.status(401).send({ error: 'Invalid signature' });
          }

          // Only now is the body trusted enough to read.
          const routeKey = adapter.routeKey(request.body);
          if (!routeKey) return reply.status(200).send({ ok: true });

          // Rate limited on our address, after verification: a signed flood is still a
          // flood, and the key has to be something the sender cannot choose freely.
          if (!context.limiter.take(`${adapter.descriptor.key}:${routeKey}`)) {
            request.log.warn({ provider: adapter.descriptor.key }, 'endpoint over rate limit');
            return reply.status(200).send({ ok: true });
          }

          const endpoint = await context.endpoints.get(adapter.descriptor.key, routeKey);
          // A webhook still configured on a provider after the channel was deleted. 200,
          // because the alternative is the provider disabling the endpoint for everyone.
          if (!endpoint) {
            request.log.info({ provider: adapter.descriptor.key }, 'no endpoint for this address');
            return reply.status(200).send({ ok: true });
          }

          const messages = adapter.parse(request.body);
          for (const message of messages) {
            const queued: ChannelMessage = {
              type: 'channel_message',
              tenantId: endpoint.tenant_id,
              organisationId: endpoint.organisation_id,
              provider: adapter.descriptor.key,
              channelKey: endpoint.channel_key,
              from: message.from,
              text: message.text,
              providerMessageId: message.providerMessageId,
              // FIFO caps a deduplication id at 128 characters and a provider message id
              // has no such bound. A truncated id would collide across messages rather
              // than failing, which is a far worse outcome than a hash.
              providerMessageHash: createHash('sha256')
                .update(message.providerMessageId)
                .digest('hex'),
              ...(message.providerThreadId ? { providerThreadId: message.providerThreadId } : {}),
              ...(message.sentAt === undefined ? {} : { sentAt: message.sentAt }),
              // Minted here because here is the only place that *knows*: the provider's
              // signature over this body was verified a few lines up, so this number
              // demonstrably wrote in. Egress verifies the ticket and will not send to a
              // recipient it does not name.
              replyTicket: mintReplyTicket(
                {
                  organisationId: endpoint.organisation_id,
                  provider: adapter.descriptor.key,
                  routeKey,
                  to: message.from,
                },
                context.replyTicketKey,
              ),
            };

            await context.queue.send(
              queued,
              messageGroupId(queued),
              messageDeduplicationId(queued),
            );
          }

          // The whole point. Whatever happens downstream, the provider is told yes now.
          return reply.status(200).send({ ok: true });
        },
      );
    }

    return Promise.resolve();
  };
}

/** Exposed for the tests, which drive the route rather than reimplementing it. */
export type IngressRequest = FastifyRequest;
