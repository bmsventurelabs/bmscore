/**
 * API entrypoint.
 *
 * Shutdown order matters on ECS: stop accepting connections, let in-flight requests
 * finish, then drain the tenant pools (plan.md line 523). Draining first would sever
 * queries that are still running.
 */
import { numberEnv, optionalEnv } from '@bmscore/shared';
import { buildApp } from './app.js';
import { buildContext } from './context.js';

const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

async function main(): Promise<void> {
  const context = await buildContext();
  const app = await buildApp(context);

  const port = numberEnv('PORT', 3000);
  // Must bind all interfaces, not localhost — the ALB health check reaches the task
  // over the container network.
  const host = optionalEnv('HOST', '0.0.0.0');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    context.logger.info('shutting down', { signal });

    try {
      await app.close();
      await context.shutdown();
      context.logger.info('shutdown complete');
      process.exit(0);
    } catch (error) {
      context.logger.error('error during shutdown', { error });
      process.exit(1);
    }
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, () => void shutdown(signal));
  }

  await app.listen({ port, host });
  context.logger.info('api listening', { port, host, stage: context.stage });
}

main().catch((error: unknown) => {
  console.error('failed to start api', error);
  process.exit(1);
});
