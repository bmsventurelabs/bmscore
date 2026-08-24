/**
 * Process-wide dependencies, built once at boot.
 *
 * Choosing the AWS or local implementations happens here and nowhere else, so route
 * handlers never branch on environment (plan.md §53).
 */
import { ControlPlane } from '@bmscore/control-plane';
import { CognitoTokenVerifier, DevTokenVerifier, type TokenVerifier } from '@bmscore/auth';
import {
  ControlPlaneTenantRuntimeResolver,
  type TenantRuntimeResolver,
} from '@bmscore/tenant-runtime';
import {
  SecretsManagerCredentialsProvider,
  TenantConnectionManager,
  auroraTlsOptions,
  type CredentialsProvider,
} from '@bmscore/tenant-db';
import { MetadataCache, RecordEngine, SchemaManager } from '@bmscore/records';
import { AgentFactory, AgentService, ModelFactory, ThreadService } from '@bmscore/agents';
import { ApprovalService, WorkflowRunner } from '@bmscore/workflows';
import {
  EventBridgeScheduleManager,
  InMemoryEventPublisher,
  InMemoryScheduleManager,
  SqsEventPublisher,
  type EventPublisher,
  type ScheduleManager,
} from '@bmscore/events';
import { FileService } from '@bmscore/files';
import { createLogger, isLocalMode, optionalEnv, type Logger } from '@bmscore/shared';

export interface AppContext {
  logger: Logger;
  controlPlane: ControlPlane;
  tokenVerifier: TokenVerifier;
  tenantResolver: TenantRuntimeResolver;
  connections: TenantConnectionManager;
  /** Shared by SchemaManager, RecordEngine and FileService so invalidation reaches all three. */
  metadata: MetadataCache;
  schemaManager: SchemaManager;
  recordEngine: RecordEngine;
  files: FileService;
  /** Phase 3 — the model allowlist and the agent runtime (plan.md §23-§29). */
  models: ModelFactory;
  agents: AgentService;
  threads: ThreadService;
  agentFactory: AgentFactory;
  /** Phase 4 — events, workflows and approvals (plan.md §§20-22, §§30-36). */
  eventPublisher: EventPublisher;
  workflows: WorkflowRunner;
  approvals: ApprovalService;
  scheduleManager: ScheduleManager;
  stage: string;
  region: string;
  /** ARN of the tenant provisioning state machine; absent in local mode. */
  provisioningStateMachineArn?: string;
  /**
   * ARN of the template installation state machine; absent in local mode, where
   * installation runs in-process instead (plan.md §53).
   */
  templateInstallStateMachineArn?: string;
  shutdown(): Promise<void>;
}

export interface BuildContextOptions {
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /** Test seams — supplying any of these skips constructing the AWS-backed default. */
  controlPlane?: ControlPlane;
  tokenVerifier?: TokenVerifier;
  tenantResolver?: TenantRuntimeResolver;
  connections?: TenantConnectionManager;
  credentialsProvider?: CredentialsProvider;
  metadata?: MetadataCache;
  schemaManager?: SchemaManager;
  recordEngine?: RecordEngine;
  files?: FileService;
  models?: ModelFactory;
  agents?: AgentService;
  threads?: ThreadService;
  agentFactory?: AgentFactory;
  eventPublisher?: EventPublisher;
  workflows?: WorkflowRunner;
  approvals?: ApprovalService;
  scheduleManager?: ScheduleManager;
}

export async function buildContext(options: BuildContextOptions = {}): Promise<AppContext> {
  const env = options.env ?? process.env;
  const logger = options.logger ?? createLogger({ service: 'api' });
  const local = isLocalMode(env);

  const controlPlane = options.controlPlane ?? ControlPlane.fromEnv(env);

  const tokenVerifier = options.tokenVerifier ?? (await buildTokenVerifier(env, logger));

  const tenantResolver =
    options.tenantResolver ?? new ControlPlaneTenantRuntimeResolver(controlPlane, { logger });

  const connections =
    options.connections ??
    new TenantConnectionManager({
      logger,
      credentialsProvider:
        options.credentialsProvider ??
        new SecretsManagerCredentialsProvider({
          region: optionalEnv('AWS_REGION', 'af-south-1', env),
        }),
      // Aurora requires TLS and is signed by an Amazon RDS root CA that is not in
      // Node's default trust store; local Postgres in Docker offers no TLS at all.
      ssl: local ? undefined : auroraTlsOptions(),
    });

  // Record mutations publish their committed outbox event from this process, so the
  // API sends to the queue even though only the worker consumes from it. Without a
  // queue url the outbox still records everything and the worker's reconciler relays
  // it — a few seconds later rather than immediately.
  const queueUrl = env.WORKFLOW_QUEUE_URL;
  const eventPublisher =
    options.eventPublisher ??
    (queueUrl
      ? new SqsEventPublisher({
          queueUrl,
          region: optionalEnv('AWS_REGION', 'af-south-1', env),
          logger,
        })
      : new InMemoryEventPublisher());

  // One metadata cache behind all three services: a schema change invalidates it once
  // and every reader sees the new shape (plan.md line 776).
  const metadata = options.metadata ?? new MetadataCache();
  const schemaManager =
    options.schemaManager ?? new SchemaManager({ connections, metadata, logger });
  const recordEngine =
    options.recordEngine ?? new RecordEngine({ connections, metadata, logger, eventPublisher });
  const files = options.files ?? new FileService({ connections, metadata, logger });

  // The allowlist is validated at boot, not at first use: a typo in
  // BEDROCK_ALLOWED_MODELS should fail the deployment, not the first agent run.
  const models = options.models ?? ModelFactory.fromEnv(env, logger);
  const agents = options.agents ?? new AgentService({ connections, metadata, models, logger });
  const threads = options.threads ?? new ThreadService({ connections, logger });
  const approvals = options.approvals ?? new ApprovalService();

  // These two genuinely need each other: a workflow's `agent.run` step runs an agent,
  // and an agent's `start_workflow` tool starts a workflow. The cycle is broken with a
  // thin indirection rather than by dropping one direction — an agent that cannot start
  // a workflow fails §28, and a workflow that cannot run an agent fails §31.
  //
  // The API starts runs and reads them; it never resumes one. Resuming happens in the
  // worker, so a parked run survives this process exiting (plan.md §37).
  const agentRunnerRef: { current?: AgentFactory } = {};
  const workflows =
    options.workflows ??
    new WorkflowRunner({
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

  const agentFactory =
    options.agentFactory ??
    new AgentFactory({
      connections,
      recordEngine,
      metadata,
      models,
      logger,
      workflows,
      approvals,
    });
  agentRunnerRef.current = agentFactory;
  const scheduleManager = options.scheduleManager ?? buildScheduleManager(env, logger);

  return {
    logger,
    controlPlane,
    tokenVerifier,
    tenantResolver,
    connections,
    metadata,
    schemaManager,
    recordEngine,
    files,
    models,
    agents,
    threads,
    agentFactory,
    eventPublisher,
    workflows,
    approvals,
    scheduleManager,
    stage: optionalEnv('BMSCORE_STAGE', 'dev', env),
    region: optionalEnv('AWS_REGION', 'af-south-1', env),
    provisioningStateMachineArn: env.TENANT_PROVISIONING_STATE_MACHINE_ARN,
    templateInstallStateMachineArn: env.TEMPLATE_INSTALL_STATE_MACHINE_ARN,
    async shutdown() {
      await connections.drain();
    },
  };
}

async function buildTokenVerifier(env: NodeJS.ProcessEnv, logger: Logger): Promise<TokenVerifier> {
  if (isLocalMode(env) && env.BMSCORE_ALLOW_DEV_AUTH === 'true') {
    const jwk = env.DEV_AUTH_PUBLIC_JWK;
    if (!jwk) {
      throw new Error('BMSCORE_ALLOW_DEV_AUTH=true requires DEV_AUTH_PUBLIC_JWK');
    }
    logger.warn('using development JWT verifier — never enable this outside local development');
    return new DevTokenVerifier(JSON.parse(jwk), env);
  }

  const verifier = CognitoTokenVerifier.fromEnv(env);

  // Pull the JWKS at boot so the first authenticated request is not slowed by it —
  // but never let this be fatal. The verifier fetches lazily on first use anyway, so
  // a transient failure here would otherwise turn a brief Cognito hiccup into a
  // crash-looping task that ECS rolls back, which is far harder to diagnose than a
  // slow first request.
  try {
    await verifier.warmUp();
    logger.info('cognito jwks warmed');
  } catch (error) {
    logger.warn('could not warm cognito jwks at startup; will fetch on first use', { error });
  }
  return verifier;
}

/**
 * The scheduler, or a local stand-in.
 *
 * All three settings come from MessagingStack. When any is missing — local development,
 * or a deployment where the stack has not been wired — schedules are held in memory
 * instead. That degrades the schedule trigger only: every other trigger type is
 * unaffected, which is better than refusing to boot the whole API over a feature the
 * tenant may not be using.
 */
function buildScheduleManager(env: NodeJS.ProcessEnv, logger: Logger): ScheduleManager {
  const groupName = env.SCHEDULER_GROUP_NAME;
  const executionRoleArn = env.SCHEDULER_EXECUTION_ROLE_ARN;
  const queueArn = env.WORKFLOW_QUEUE_ARN;

  if (!groupName || !executionRoleArn || !queueArn) {
    logger.warn('scheduler is not configured; scheduled triggers will not fire', {
      has_group: Boolean(groupName),
      has_role: Boolean(executionRoleArn),
      has_queue_arn: Boolean(queueArn),
    });
    return new InMemoryScheduleManager();
  }

  return new EventBridgeScheduleManager({
    groupName,
    executionRoleArn,
    queueArn,
    region: optionalEnv('AWS_REGION', 'af-south-1', env),
    logger,
  });
}
