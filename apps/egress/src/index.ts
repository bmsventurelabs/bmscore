/**
 * `apps/egress` — the only process in this platform with a route to the internet.
 *
 * It sits alone in the `private-egress` subnet group, carries `egressSecurityGroup`, and
 * is therefore the one task that **cannot** open a socket to a tenant Aurora cluster
 * (`network-stack.ts`, §2.28). That combination is the whole security argument: internet
 * access and tenant-database reach exist in different processes, so a prompt injection
 * that reaches the agent tier finds no egress, and a compromise of this tier finds no
 * data.
 *
 * Keeping it that way is a matter of not adding things. Anything that would give this
 * process a database pool, a control-plane client or a tenant registry lookup is a change
 * to the platform's security model, not a convenience.
 */
import { buildApp } from './app.js';
import { createContext } from './context.js';
import { numberEnv } from '@bmscore/shared';

async function main(): Promise<void> {
  const context = createContext();
  const app = await buildApp(context);
  const port = numberEnv('PORT', 3000);

  await app.listen({ port, host: '0.0.0.0' });
  context.logger.info('egress listening', { port });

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
  console.error('egress failed to start', error);
  process.exit(1);
});
