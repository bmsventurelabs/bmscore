/**
 * Process-wide dependencies, built once at boot.
 *
 * Choosing the AWS or local implementations happens here and nowhere else, so route
 * handlers never branch on environment (plan.md §53).
 */
import { ControlPlane } from '@bmscore/control-plane';
import {
  CognitoTokenVerifier,
  CognitoUserProfileClient,
  DevTokenVerifier,
  DevUserProfileClient,
  type TokenVerifier,
  type UserProfileClient,
} from '@bmscore/auth';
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
import { HttpConnectorGateway, type EgressClient } from '@bmscore/agents';
import { ApprovalService, WorkflowRunner } from '@bmscore/workflows';
import { InboxWorkflowNotifier, NotificationService } from '@bmscore/inbox';
import {
  EventBridgeScheduleManager,
  InMemoryEventPublisher,
  InMemoryScheduleManager,
  SqsEventPublisher,
  createSqsClient,
  type EventPublisher,
  type ScheduleManager,
} from '@bmscore/events';
import { FileService } from '@bmscore/files';
import {
  EmailLogRepository,
  EmailSender,
  EmailTemplatesRepository,
  InProcessEmailPublisher,
  NoopEmailPublisher,
  SqsEmailPublisher,
  createEmailDocumentClient,
  localEmailProvider,
  resolveEmailTableNames,
  type EmailPublisher,
} from '@bmscore/notifications';
import { createLogger, isLocalMode, optionalEnv, type Logger } from '@bmscore/shared';

export interface AppContext {
  logger: Logger;
  controlPlane: ControlPlane;
  tokenVerifier: TokenVerifier;
  /**
   * Self-service Cognito profile access, authorised by the caller's own access token.
   * Never admin: this can only ever act on whoever presented the token.
   */
  userProfiles: UserProfileClient;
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
  /**
   * The route to `apps/egress`, or `undefined` where connectors are not enabled.
   *
   * `undefined` is a working deployment: the connector routes answer 503 with a message
   * naming the missing configuration, and agents are offered no connector tools. This
   * task has no internet access of its own and must never be given any (§2.28).
   */
  egress?: EgressClient;
  /** Phase 4 — events, workflows and approvals (plan.md §§20-22, §§30-36). */
  eventPublisher: EventPublisher;
  /**
   * The only way a task inside the VPC can cause an email to be sent.
   *
   * **Nothing in the API publishes yet** — Stage 3's invitations are the first caller.
   * It is wired here rather than with them because it is infrastructure rather than
   * feature: the queue, the sender and the templates all exist, and the local
   * in-process path below is what makes them exercisable before there is a route.
   */
  emailPublisher: EmailPublisher;
  workflows: WorkflowRunner;
  approvals: ApprovalService;
  /**
   * In-app notifications — the bell.
   *
   * Stateless, so one instance serves every tenant: the tenant is the `Queryable` each
   * call is handed, exactly as `SchemaManager` and `RecordEngine` take a scope.
   */
  notifications: NotificationService;
  scheduleManager: ScheduleManager;
  stage: string;
  region: string;
  /**
   * Where a link in an email should point.
   *
   * The API is reached through the same CloudFront distribution as the web app but is
   * not itself a page, so it cannot derive this from a request — and a request-derived
   * value would be attacker-controlled through `Host`, which is exactly the header you
   * must not build an invitation link from.
   */
  appUrl: string;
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
  userProfiles?: UserProfileClient;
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
  emailPublisher?: EmailPublisher;
  notifications?: NotificationService;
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

  const userProfiles = options.userProfiles ?? buildUserProfileClient(env, logger);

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
          // Decides whether a registry row's `local://` secret reference is honoured.
          env,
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

  const emailPublisher = options.emailPublisher ?? buildEmailPublisher(env, logger);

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
  const notifications = options.notifications ?? new NotificationService();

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
      // The API starts runs, so a run that fails or parks in an HTTP request raises its
      // notification here. The worker wires the same notifier for the runs it resumes.
      notifier: new InboxWorkflowNotifier({ connections, notifications, logger }),
    });

  const egress = HttpConnectorGateway.fromEnv(env, logger);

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
      // Absent unless EGRESS_BASE_URL is set, which is the working state everywhere
      // connectors are not enabled. An agent is then offered no connector tools rather
      // than tools that cannot be served (§2.28).
      connectors: egress,
    });
  agentRunnerRef.current = agentFactory;
  const scheduleManager = options.scheduleManager ?? buildScheduleManager(env, logger);

  return {
    logger,
    controlPlane,
    tokenVerifier,
    userProfiles,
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
    ...(egress ? { egress } : {}),
    eventPublisher,
    emailPublisher,
    workflows,
    approvals,
    notifications,
    scheduleManager,
    stage: optionalEnv('BMSCORE_STAGE', 'dev', env),
    region: optionalEnv('AWS_REGION', 'af-south-1', env),
    // Trailing slashes trimmed once here, so every caller can concatenate a path
    // without producing `https://host//invite/...`.
    appUrl: optionalEnv('APP_URL', 'http://localhost:3001', env).replace(/\/+$/, ''),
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
 * How this process causes an email to be sent, in three descending degrees of realism.
 *
 * **With a queue url** — production. Publish and forget; a Lambda outside the VPC
 * renders and sends. This task cannot reach a mail provider and is not supposed to be
 * able to (`decisions.md` §2, and `natGateways: 0`).
 *
 * **Local, without one** — render and "send" in process, against DynamoDB Local.
 * Deliberately more than an `InMemory` collector: it resolves the real template row, runs
 * the real renderer and writes a real send-log row, so everything the deployed sender
 * does is exercised by clicking around. The outbound call is stubbed unless
 * `RESEND_API_KEY` and `EMAIL_FROM_ADDRESS` are both set, which is the only way to reach
 * a real inbox from a laptop. What this does *not* prove is the queue, which is what the
 * ElasticMQ check is for.
 *
 * **Neither** — drop it, loudly. A deployment whose notifications queue is not yet
 * configured should not refuse to boot over a feature nothing may be using.
 */
function buildEmailPublisher(env: NodeJS.ProcessEnv, logger: Logger): EmailPublisher {
  const queueUrl = env.NOTIFICATIONS_QUEUE_URL;
  if (queueUrl) {
    return new SqsEmailPublisher({
      queueUrl,
      client: createSqsClient(env),
      logger,
    });
  }

  if (!isLocalMode(env)) return new NoopEmailPublisher(logger);

  const client = createEmailDocumentClient(env);
  const tables = resolveEmailTableNames(env);
  const sender = new EmailSender({
    templates: new EmailTemplatesRepository(client, tables.emailTemplates, logger),
    log: new EmailLogRepository(client, tables.emailLog, logger),
    // Stubbed unless RESEND_API_KEY *and* EMAIL_FROM_ADDRESS are both set — see
    // `localEmailProvider`, which refuses to run outside local mode at all.
    provider: localEmailProvider({ env, logger }),
    from: optionalEnv('EMAIL_FROM_ADDRESS', 'bmscore <no-reply@bmscore.invalid>', env),
    logger,
  });

  logger.warn('email is delivered in-process');
  return new InProcessEmailPublisher((message) => sender.send(message), logger);
}

/**
 * Cognito's self-service profile API, or a local stand-in.
 *
 * Chosen by the same rule as the token verifier immediately above, and for the same
 * reason: local development has no user pool, so the real client would fail every call
 * with a 401 that reads like an expired token. The stand-in writes the display name to
 * the projection alone — see `DevUserProfileClient` for what that gives up.
 */
function buildUserProfileClient(env: NodeJS.ProcessEnv, logger: Logger): UserProfileClient {
  if (isLocalMode(env) && env.BMSCORE_ALLOW_DEV_AUTH === 'true') {
    const jwk = env.DEV_AUTH_PUBLIC_JWK;
    if (!jwk) throw new Error('BMSCORE_ALLOW_DEV_AUTH=true requires DEV_AUTH_PUBLIC_JWK');
    logger.warn('using development profile client — display names are not written to cognito');
    return new DevUserProfileClient(JSON.parse(jwk), env);
  }

  return new CognitoUserProfileClient({ region: optionalEnv('AWS_REGION', 'af-south-1', env) });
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
