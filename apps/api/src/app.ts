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
import { hardeningPlugin } from './plugins/hardening.js';
import { errorHandlerPlugin } from './plugins/error-handler.js';
import { agentRoutes } from './routes/agents.js';
import { apiKeyRoutes } from './routes/api-keys.js';
import { auditRoutes } from './routes/audit.js';
import { workflowRoutes } from './routes/workflows.js';
import { workflowRunRoutes } from './routes/workflow-runs.js';
import { approvalRoutes } from './routes/approvals.js';
import { collectionRoutes } from './routes/collections.js';
import { connectorRoutes } from './routes/connectors.js';
import { channelRoutes } from './routes/channels.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { fileRoutes } from './routes/files.js';
import { invitationRoutes } from './routes/invitations.js';
import { memberRoutes } from './routes/members.js';
import { notificationRoutes } from './routes/notifications.js';
import { organisationRoutes } from './routes/organisations.js';
import { recordRoutes } from './routes/records.js';
import { templateRoutes } from './routes/templates.js';
import { transferRoutes } from './routes/transfer.js';
import { trashRoutes } from './routes/trash.js';
import { userRoutes } from './routes/users.js';
import { workspaceRoutes } from './routes/workspaces.js';

export async function buildApp(context: AppContext): Promise<FastifyInstance> {
  const fastify = Fastify({
    logger: {
      level: optionalEnv('LOG_LEVEL', 'info'),
      // plan.md §49 wants request_id on log lines; Fastify's own logger carries it
      // through `request.log` once the id is set here.
      redact: {
        // `req.body` is redacted even though Fastify does not log bodies by default.
        // Two routes now carry a secret in one — the channel access token and the
        // connector OAuth callback — so the safe default is stated here rather than
        // depending on a Fastify default that a later `logBody` option could change.
        paths: ['req.headers.authorization', 'req.headers.cookie', 'req.body'],
        remove: true,
      },
    },
    genReqId: (request) => (request.headers['x-request-id'] as string | undefined) ?? randomUUID(),
    // CloudFront and the ALB terminate TLS, so the client IP and protocol arrive in
    // forwarded headers.
    trustProxy: true,
    disableRequestLogging: false,
    /**
     * 256 KB, down from Fastify's 1 MB default.
     *
     * Every ordinary request in this API is a record's values, a workflow definition or
     * a filter — all comfortably inside this. The one route that legitimately carries
     * megabytes is the CSV import, which raises its own limit rather than the whole
     * platform accepting a megabyte on every path that forgot to think about it.
     */
    bodyLimit: 256 * 1024,
  });

  await fastify.register(errorHandlerPlugin);

  // Before CORS and before auth: a refused caller should not cost a preflight or a JWT
  // verification, and the security headers must be on the error responses too.
  await fastify.register(hardeningPlugin());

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
  await fastify.register(memberRoutes(context), { prefix: '/api' });
  await fastify.register(invitationRoutes(context), { prefix: '/api' });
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
  await fastify.register(trashRoutes(context), { prefix: '/api' });
  await fastify.register(notificationRoutes(context), { prefix: '/api' });
  await fastify.register(auditRoutes(context), { prefix: '/api' });
  await fastify.register(transferRoutes(context), { prefix: '/api' });
  await fastify.register(apiKeyRoutes(context), { prefix: '/api' });
  await fastify.register(connectorRoutes(context), { prefix: '/api' });
  await fastify.register(channelRoutes(context), { prefix: '/api' });

  return fastify;
}
