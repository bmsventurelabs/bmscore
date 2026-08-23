/**
 * Translates domain errors into HTTP responses.
 *
 * Anything that is not an `AppError` becomes a bare 500: an unexpected failure must
 * not leak a stack trace, a driver message or a hostname to the caller.
 */
import fp from 'fastify-plugin';
import type { FastifyPluginAsync } from 'fastify';
import { ZodError } from 'zod';
import { isAppError } from '@bmscore/shared';

export const errorHandlerPlugin: FastifyPluginAsync = fp(async (fastify) => {
  fastify.setErrorHandler((error, request, reply) => {
    if (isAppError(error)) {
      // Client errors are expected traffic; only server-side faults are log-worthy.
      const level = error.statusCode >= 500 ? 'error' : 'warn';
      request.log[level]({ err: error, code: error.code }, error.message);
      return reply
        .status(error.statusCode)
        .send({ error: { code: error.code, message: error.message } });
    }

    if (error instanceof ZodError) {
      request.log.warn({ issues: error.issues }, 'request validation failed');
      return reply.status(400).send({
        error: {
          code: 'validation_error',
          message: 'Request validation failed',
          issues: error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      });
    }

    // Fastify's own errors (body parsing, schema validation, rate limiting) carry a
    // statusCode and a safe message.
    const fastifyError = error as { statusCode?: number; code?: string; message?: string };
    if (typeof fastifyError.statusCode === 'number' && fastifyError.statusCode < 500) {
      request.log.warn({ err: error }, fastifyError.message ?? 'request error');
      return reply.status(fastifyError.statusCode).send({
        error: {
          code: fastifyError.code ?? 'bad_request',
          message: fastifyError.message ?? 'Bad request',
        },
      });
    }

    request.log.error({ err: error }, 'unhandled error');
    return reply
      .status(500)
      .send({ error: { code: 'internal_error', message: 'Internal server error' } });
  });

  fastify.setNotFoundHandler((_request, reply) =>
    reply.status(404).send({ error: { code: 'not_found', message: 'Route not found' } }),
  );
});
