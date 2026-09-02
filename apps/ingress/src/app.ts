/**
 * The ingress Fastify app.
 *
 * ## The content-type parser is the security-relevant part of this file
 *
 * Every provider signs the **exact bytes** it sent. Fastify's default JSON parser hands
 * the route a parsed object and throws the bytes away, and re-serialising that object
 * produces semantically identical JSON with a different HMAC — so the signature check
 * would fail on every legitimate request, and the obvious "fix" is to stop checking.
 *
 * So the parser below keeps the `Buffer` on the request *and* parses it, in that order.
 * `packages/channels/test/adapters.test.ts` asserts the failure directly, so nobody can
 * simplify this away and have the suite stay green.
 *
 * A malformed body is not an error here: it is stored as `null` and the route answers 200.
 * A provider that receives a 400 retries for half an hour and then disables the endpoint
 * for every tenant on it.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { optionalEnv } from '@bmscore/shared';
import type { IngressContext } from './context.js';
import { webhookRoutes } from './webhook-routes.js';

export async function buildApp(context: IngressContext): Promise<FastifyInstance> {
  const fastify = Fastify({
    logger: {
      level: optionalEnv('LOG_LEVEL', 'info'),
      redact: {
        // A webhook body is somebody's private message to a business. It never reaches a
        // log line, and neither does the signature that would let it be replayed.
        paths: [
          'req.headers.authorization',
          'req.headers["x-hub-signature-256"]',
          'req.headers["x-slack-signature"]',
          'req.headers["x-telegram-bot-api-secret-token"]',
          'req.body',
        ],
        remove: true,
      },
    },
    genReqId: (request) => (request.headers['x-request-id'] as string | undefined) ?? randomUUID(),
    trustProxy: true,
    // Meta batches messages; Slack sends whole message events. 1 MB is generous for both
    // and far below anything that would let one POST occupy a task.
    bodyLimit: 1024 * 1024,
  });

  fastify.addContentTypeParser(
    ['application/json', 'application/json; charset=utf-8'],
    { parseAs: 'buffer' },
    (request, body: Buffer, done) => {
      // The raw bytes first. Everything about signature verification depends on this
      // being the payload the provider actually signed.
      request.rawBody = body;
      try {
        done(null, body.length === 0 ? {} : JSON.parse(body.toString('utf8')));
      } catch {
        // 200 with a null body beats a 400 that gets the endpoint disabled.
        done(null, null);
      }
    },
  );

  // Slack sends `url_verification` as JSON but interaction payloads as form-encoded; the
  // raw body still has to survive, so the same treatment applies.
  fastify.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'buffer' },
    (request, body: Buffer, done) => {
      request.rawBody = body;
      done(null, Object.fromEntries(new URLSearchParams(body.toString('utf8'))));
    },
  );

  fastify.setErrorHandler((error: unknown, request, reply) => {
    const fault = error as { statusCode?: number; message?: string };
    const status = fault.statusCode ?? 500;

    // A 4xx is a statement about the *request* — wrong media type, wrong path, refused
    // signature — and the sender needs to hear it. Answering 200 to those is how a
    // misconfigured provider looks healthy for a week while delivering nothing.
    if (status >= 400 && status < 500) {
      request.log.warn({ err: error, status }, 'ingress refused a request');
      return reply.status(status).send({ error: fault.message ?? 'Bad request' });
    }

    // A 5xx is a statement about *us*, and here it is worth swallowing. A provider that
    // receives one retries for about half an hour and then disables the endpoint — for
    // every tenant on it, not just the one whose message hit the bug. So one fault
    // becomes an outage. The failure goes to the log, where it belongs, and the message
    // is lost rather than the channel.
    request.log.error({ err: error }, 'unhandled ingress error');
    return reply.status(200).send({ ok: true });
  });

  await fastify.register(webhookRoutes(context));
  return fastify;
}
