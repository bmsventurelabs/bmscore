/**
 * The egress Fastify app. Separated from `index.ts` so tests can build one without a
 * listening socket, exactly as `apps/api` does.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { AppError, optionalEnv } from '@bmscore/shared';
import { ZodError } from 'zod';
import type { EgressContext } from './context.js';
import { connectorRoutes } from './connector-routes.js';
import { channelSendRoutes } from './channel-routes.js';
import { mcpRoutes } from './mcp-routes.js';

export async function buildApp(context: EgressContext): Promise<FastifyInstance> {
  const fastify = Fastify({
    logger: {
      level: optionalEnv('LOG_LEVEL', 'info'),
      redact: {
        // This process handles OAuth codes and access tokens. Nothing that could carry
        // one may reach a log line — including the request body, which `exchange` fills
        // with an authorisation code.
        paths: ['req.headers.authorization', 'req.headers.cookie', 'req.body'],
        remove: true,
      },
    },
    genReqId: (request) => (request.headers['x-request-id'] as string | undefined) ?? randomUUID(),
    bodyLimit: 256 * 1024,
  });

  fastify.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply
        .status(400)
        .send({ error: { message: 'Invalid request', issues: error.issues } });
    }
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({ error: { message: error.message } });
    }
    request.log.error({ err: error }, 'unhandled egress error');
    // Never the provider's message: it can carry a token fragment or an internal URL,
    // and it would travel back to a model's context by way of a tool error.
    return reply.status(500).send({ error: { message: 'Internal error' } });
  });

  fastify.get('/health', () => ({
    status: 'ok',
    connectors: context.connectors.map((adapter) => adapter.descriptor.key),
  }));

  await fastify.register(connectorRoutes(context));
  await fastify.register(channelSendRoutes(context));
  await fastify.register(mcpRoutes(context));
  return fastify;
}
