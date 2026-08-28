/**
 * The worker (plan.md §37, lines 1513-1551).
 *
 * Phase 1 shipped this as a deliberate no-op: the process shape, a health endpoint and
 * correct SIGTERM draining, so that the deployment path was proven before real work
 * landed. Phase 4 is that work. It now does four of the things §37 lists — consume SQS,
 * run and resume workflows, evaluate waits, process approvals — plus outbox recovery.
 *
 * One shared service for every tenant (line 1537). Nothing here is per-tenant except the
 * runtime each message resolves for itself.
 */
import { createServer } from 'node:http';
import { numberEnv } from '@bmscore/shared';
import { buildWorkerContext } from './context.js';
import { QueueConsumer } from './queue-consumer.js';

async function main(): Promise<void> {
  const context = buildWorkerContext();
  const { logger } = context;

  // Outbox recovery runs whether or not a queue is configured: it is what makes the
  // outbox a guarantee rather than a best effort (plan.md §22).
  context.reconciler.start();

  // Usage metering (plan.md §49). Independent of the queue for the same reason: it
  // reads what already happened, so it has work to do even with nothing to consume.
  context.usageAggregator.start();

  // The purge sweep. Also queue-independent, and for a third reason worth stating: the
  // trash fills up whether or not anything is consuming work, so a deployment with a
  // misconfigured queue must still honour "deleted after fourteen days".
  context.trashSweeper.start();

  const consumer = context.queueUrl
    ? new QueueConsumer({ context, queueUrl: context.queueUrl })
    : undefined;
  consumer?.start();

  if (!consumer) {
    logger.warn('no WORKFLOW_QUEUE_URL; running reconciliation only, not consuming work');
  }

  const port = numberEnv('PORT', 3001);
  const server = createServer((request, response) => {
    if (request.url === '/health' || request.url === '/health/ready') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          status: 'ok',
          stage: context.stage,
          tenant_pools: context.connections.size,
          consuming: Boolean(consumer),
        }),
      );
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
    // Stop taking new work before closing the pools the in-flight work is using.
    await consumer?.stop();
    await context.shutdown();
    logger.info('shutdown complete');
    process.exit(0);
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void shutdown(signal));
  }

  server.listen(port, '0.0.0.0', () => {
    logger.info('worker started', {
      port,
      stage: context.stage,
      control_plane_tables: context.controlPlane.tables.tenantRegistry,
      queue_url: context.queueUrl ?? null,
    });
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`worker failed to start: ${String(error)}\n`);
  process.exit(1);
});
