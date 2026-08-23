/**
 * Worker skeleton (plan.md Phase 1, line 2196).
 *
 * Phase 1 deliberately gives the worker no workload. Its job description — outbox
 * relay, SQS consumption, scheduled workflow dispatch (plan.md §37) — belongs to
 * Phase 4. What exists now is the process shape: configuration, structured logging,
 * a liveness endpoint for the ECS health check, and correct SIGTERM draining. Getting
 * the deployment path exercised before real work lands means Phase 4 adds handlers
 * rather than debugging container lifecycle.
 */
import { createServer } from 'node:http';
import { ControlPlane } from '@bmscore/control-plane';
import {
  SecretsManagerCredentialsProvider,
  TenantConnectionManager,
  auroraTlsOptions,
} from '@bmscore/tenant-db';
import { createLogger, isLocalMode, numberEnv, optionalEnv } from '@bmscore/shared';

const logger = createLogger({ service: 'worker' });

async function main(): Promise<void> {
  const stage = optionalEnv('BMSCORE_STAGE', 'dev');
  const local = isLocalMode();

  // Constructed now so the IAM permissions and network path are proven by the
  // deployment, not discovered to be missing in Phase 4.
  const controlPlane = ControlPlane.fromEnv();
  const connections = new TenantConnectionManager({
    logger,
    credentialsProvider: new SecretsManagerCredentialsProvider(),
    ssl: local ? undefined : auroraTlsOptions(),
  });

  const port = numberEnv('PORT', 3001);
  const server = createServer((request, response) => {
    if (request.url === '/health' || request.url === '/health/ready') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', stage, tenant_pools: connections.size }));
      return;
    }
    response.writeHead(404).end();
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { signal });

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await connections.drain();
    logger.info('shutdown complete');
    process.exit(0);
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void shutdown(signal));
  }

  server.listen(port, '0.0.0.0', () => {
    logger.info('worker started', {
      port,
      stage,
      control_plane_tables: controlPlane.tables.tenantRegistry,
    });
  });
}

main().catch((error: unknown) => {
  logger.error('worker failed to start', { error });
  process.exit(1);
});
