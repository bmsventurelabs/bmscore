/**
 * `apps/ingress` — the public front door for messaging webhooks (§2.29).
 *
 * Behind the **existing** ALB on `/webhooks/*`, so it inherits CloudFront, TLS and Shield
 * Standard rather than opening a second public origin. In the **isolated** subnets on
 * `appSecurityGroup`, because receiving needs no egress: this service verifies a
 * signature, looks up one control-plane table and puts a message on a queue.
 *
 * It is the part of the platform most exposed to the public and the part that can do the
 * least. Anything that would give it a tenant database pool, an agent, or a route out is
 * a change to that property rather than a feature.
 */
import { buildApp } from './app.js';
import { createContext } from './context.js';
import { numberEnv } from '@bmscore/shared';

async function main(): Promise<void> {
  const context = createContext();
  const app = await buildApp(context);
  const port = numberEnv('PORT', 3000);

  await app.listen({ port, host: '0.0.0.0' });
  context.logger.info('ingress listening', { port });

  const shutdown = (signal: string) => {
    context.logger.info('shutting down', { signal });
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

main().catch((error: unknown) => {
  console.error('ingress failed to start', error);
  process.exit(1);
});
