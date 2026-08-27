/**
 * Fastify application assembly. Separated from `server.ts` so tests can build an app
 * with injected dependencies and no listening socket.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { randomUUID } from 'node:crypto';
import { optionalEnv } from '@bmscore/shared';
import type { AppContext } from './context.js';
import { authPlugin } from './plugins/auth.js';
import { errorHandlerPlugin } from './plugins/error-handler.js';
import { agentRoutes } from './routes/agents.js';
import { workflowRoutes } from './routes/workflows.js';
import { workflowRunRoutes } from './routes/workflow-runs.js';
import { approvalRoutes } from './routes/approvals.js';
import { collectionRoutes } from './routes/collections.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { fileRoutes } from './routes/files.js';
import { organisationRoutes } from './routes/organisations.js';
import { recordRoutes } from './routes/records.js';
import { templateRoutes } from './routes/templates.js';
import { userRoutes } from './routes/users.js';
import { workspaceRoutes } from './routes/workspaces.js';

export async function buildApp(context: AppContext): Promise<FastifyInstance> {
  const fastify = Fastify({
    logger: {
      level: optionalEnv('LOG_LEVEL', 'info'),
      // plan.md §49 wants request_id on log lines; Fastify's own logger carries it
      // through `request.log` once the id is set here.
      redact: {
        paths: ['req.headers.authorization', 'req.headers.cookie'],
        remove: true,
      },
    },
    genReqId: (request) => (request.headers['x-request-id'] as string | undefined) ?? randomUUID(),
    // CloudFront and the ALB terminate TLS, so the client IP and protocol arrive in
    // forwarded headers.
    trustProxy: true,
    disableRequestLogging: false,
  });

  await fastify.register(errorHandlerPlugin);

  // In production the web app and API sit behind one CloudFront distribution, so
  // requests are same-origin and this is a no-op. It exists for local development,
  // where SvelteKit runs on a different port.
  const allowedOrigins = optionalEnv('CORS_ALLOWED_ORIGINS', '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (allowedOrigins.length > 0) {
    await fastify.register(cors, { origin: allowedOrigins, credentials: true });
  }

  await fastify.register(authPlugin(context));

  fastify.get('/health', async () => ({ status: 'ok', stage: context.stage }));
  fastify.get('/health/ready', async () => ({
    status: 'ok',
    tenant_pools: context.connections.size,
  }));

  await fastify.register(userRoutes(context), { prefix: '/api' });
  await fastify.register(organisationRoutes(context), { prefix: '/api' });
  await fastify.register(dashboardRoutes(context), { prefix: '/api' });
  await fastify.register(workspaceRoutes(context), { prefix: '/api' });
  await fastify.register(collectionRoutes(context), { prefix: '/api' });
  await fastify.register(recordRoutes(context), { prefix: '/api' });
  await fastify.register(fileRoutes(context), { prefix: '/api' });
  await fastify.register(agentRoutes(context), { prefix: '/api' });
  await fastify.register(workflowRoutes(context), { prefix: '/api' });
  await fastify.register(workflowRunRoutes(context), { prefix: '/api' });
  await fastify.register(approvalRoutes(context), { prefix: '/api' });
  await fastify.register(templateRoutes(context), { prefix: '/api' });

  return fastify;
}
