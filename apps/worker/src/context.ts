/**
 * The worker's dependencies, built once at boot.
 *
 * Deliberately parallel to `apps/api/src/context.ts`: the same domain services, wired
 * the same way, because plan.md §3 line 146 requires the API and the worker to reuse the
 * same domain packages rather than growing two implementations of the same behaviour.
 *
 * What differs is the direction of the queue. The API only ever *sends* (RecordEngine
 * relays a committed event); the worker both receives and sends, because outbox
 * reconciliation republishes on the tenant's behalf.
 */
import { ControlPlane } from '@bmscore/control-plane';
import {
  SecretsManagerCredentialsProvider,
  TenantConnectionManager,
  auroraTlsOptions,
} from '@bmscore/tenant-db';
import { MetadataCache, RecordEngine } from '@bmscore/records';
import { AgentFactory, ModelFactory } from '@bmscore/agents';
import { ApprovalService, WorkflowRunner } from '@bmscore/workflows';
import {
  InMemoryEventPublisher,
  OutboxReconciler,
  UsageAggregator,
  SqsEventPublisher,
  type EventPublisher,
} from '@bmscore/events';
import { createLogger, isLocalMode, optionalEnv, type Logger } from '@bmscore/shared';

export interface WorkerContext {
  logger: Logger;
  controlPlane: ControlPlane;
  connections: TenantConnectionManager;
  recordEngine: RecordEngine;
  workflows: WorkflowRunner;
  approvals: ApprovalService;
  publisher: EventPublisher;
  reconciler: OutboxReconciler;
  usageAggregator: UsageAggregator;
  queueUrl?: string;
  region: string;
  stage: string;
  shutdown(): Promise<void>;
}

export function buildWorkerContext(env: NodeJS.ProcessEnv = process.env): WorkerContext {
  const logger = createLogger({ service: 'worker' });
  const local = isLocalMode(env);
  const region = optionalEnv('AWS_REGION', 'af-south-1', env);
  const stage = optionalEnv('BMSCORE_STAGE', 'dev', env);
  const queueUrl = env.WORKFLOW_QUEUE_URL;

  const controlPlane = ControlPlane.fromEnv(env);
  const connections = new TenantConnectionManager({
    logger,
    credentialsProvider: new SecretsManagerCredentialsProvider({ region, env }),
    ssl: local ? undefined : auroraTlsOptions(),
  });

  // Without a queue url there is nowhere to relay to. That is normal locally and a
  // misconfiguration in a deployment, so it is a warning rather than a crash: the outbox
  // still records every event, and nothing is lost while it is unset.
  const publisher: EventPublisher = queueUrl
    ? new SqsEventPublisher({ queueUrl, region, logger })
    : new InMemoryEventPublisher();
  if (!queueUrl) {
    logger.warn('WORKFLOW_QUEUE_URL is not set; events will be collected, not relayed');
  }

  const metadata = new MetadataCache();
  const recordEngine = new RecordEngine({
    connections,
    metadata,
    logger,
    eventPublisher: publisher,
  });

  // The worker runs agents inside workflow steps, which is what Appendix C7 flagged as
  // missing: an HTTP request is the wrong place for work that must survive a restart.
  const models = ModelFactory.fromEnv(env, logger);
  const approvals = new ApprovalService();

  // A workflow step runs an agent, and an agent tool starts a workflow. Same mutual
  // dependency the API has, broken the same way — see `apps/api/src/context.ts`.
  const agentRunnerRef: { current?: AgentFactory } = {};
  const workflows = new WorkflowRunner({
    connections,
    recordEngine,
    agents: {
      run: (request, message) => {
        const factory = agentRunnerRef.current;
        if (!factory) throw new Error('agent runtime is not ready');
        return factory.run(request, message);
      },
    },
    logger,
  });

  const agentFactory = new AgentFactory({
    connections,
    recordEngine,
    metadata,
    models,
    logger,
    workflows,
    approvals,
  });
  agentRunnerRef.current = agentFactory;

  const reconciler = new OutboxReconciler({ connections, controlPlane, publisher, logger });
  const usageAggregator = new UsageAggregator({ connections, controlPlane, logger });

  return {
    logger,
    controlPlane,
    connections,
    recordEngine,
    workflows,
    approvals,
    publisher,
    reconciler,
    usageAggregator,
    ...(queueUrl ? { queueUrl } : {}),
    region,
    stage,
    async shutdown() {
      reconciler.stop();
      usageAggregator.stop();
      await connections.drain();
    },
  };
}
