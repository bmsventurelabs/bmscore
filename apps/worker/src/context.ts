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
import { MetadataCache, RecordEngine, loadCollections } from '@bmscore/records';
import { AgentFactory, ModelFactory } from '@bmscore/agents';
import { HttpConnectorGateway } from '@bmscore/agents';
import { ApprovalService, WorkflowRunner } from '@bmscore/workflows';
import { InboxWorkflowNotifier, NotificationService } from '@bmscore/inbox';
import {
  InMemoryEventPublisher,
  OutboxReconciler,
  TrashSweeper,
  UsageAggregator,
  SqsEventPublisher,
  type EventPublisher,
} from '@bmscore/events';
import { boundQueryable } from '@bmscore/records';
import { HttpChannelSender, type ChannelSenderClient } from './channel-sender.js';
import { createLogger, isLocalMode, optionalEnv, type Logger } from '@bmscore/shared';

export interface WorkerContext {
  logger: Logger;
  controlPlane: ControlPlane;
  connections: TenantConnectionManager;
  recordEngine: RecordEngine;
  workflows: WorkflowRunner;
  approvals: ApprovalService;
  /** Runs an agent turn for a channel message. The same factory the API streams from. */
  agents: AgentFactory;
  /**
   * The route out for a channel reply, or `undefined` where no egress service is
   * configured. A channel message then runs and is recorded but cannot be answered, which
   * is logged as an error rather than silently swallowed.
   */
  channels?: ChannelSenderClient;
  publisher: EventPublisher;
  reconciler: OutboxReconciler;
  usageAggregator: UsageAggregator;
  trashSweeper: TrashSweeper;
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
  const notifications = new NotificationService();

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
    // The worker is where most runs actually finish — an approval resumed here, a
    // scheduled run that fails at 3am — so this is the notifier that fires most often.
    // The API wires the same one for runs that start and fail inside a request.
    notifier: new InboxWorkflowNotifier({ connections, notifications, logger }),
  });

  const channels = HttpChannelSender.fromEnv(env, logger);

  const agentFactory = new AgentFactory({
    connections,
    recordEngine,
    metadata,
    models,
    logger,
    workflows,
    approvals,
    // Absent unless EGRESS_BASE_URL is set. See the API's context for the reasoning.
    connectors: HttpConnectorGateway.fromEnv(env, logger),
  });
  agentRunnerRef.current = agentFactory;

  const reconciler = new OutboxReconciler({ connections, controlPlane, publisher, logger });
  const usageAggregator = new UsageAggregator({ connections, controlPlane, logger });

  /**
   * The purge sweep, wired here rather than inside `@bmscore/events`.
   *
   * `TrashSweeper` takes the records layer as two narrow interfaces instead of importing
   * `RecordEngine`, because `@bmscore/records` already depends on `@bmscore/events` for
   * the outbox — importing back would close the cycle. The worker owns both packages, so
   * it is the right place to introduce them to each other.
   *
   * `listForSweep` reads the tenant's whole collection list, live ones only: a
   * *tombstoned* collection's records are purged when the collection itself is purged,
   * which is an operator action, not this timer's business.
   */
  const trashSweeper = new TrashSweeper({
    connections,
    controlPlane,
    records: recordEngine,
    collections: {
      async listForSweep(runtime) {
        const collections = await loadCollections(boundQueryable(connections, runtime));
        return collections.map((collection) => ({
          workspaceId: collection.workspaceId,
          collectionKey: collection.key,
        }));
      },
    },
    logger,
  });

  return {
    logger,
    controlPlane,
    connections,
    recordEngine,
    workflows,
    approvals,
    agents: agentFactory,
    ...(channels ? { channels } : {}),
    publisher,
    reconciler,
    usageAggregator,
    trashSweeper,
    ...(queueUrl ? { queueUrl } : {}),
    region,
    stage,
    async shutdown() {
      reconciler.stop();
      usageAggregator.stop();
      trashSweeper.stop();
      await connections.drain();
    },
  };
}
