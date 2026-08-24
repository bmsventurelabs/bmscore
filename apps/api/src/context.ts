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
  stage: string;
  region: string;
  /** ARN of the tenant provisioning state machine; absent in local mode. */
  provisioningStateMachineArn?: string;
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

  // One metadata cache behind all three services: a schema change invalidates it once
  // and every reader sees the new shape (plan.md line 776).
  const metadata = options.metadata ?? new MetadataCache();
  const schemaManager =
    options.schemaManager ?? new SchemaManager({ connections, metadata, logger });
  const recordEngine = options.recordEngine ?? new RecordEngine({ connections, metadata, logger });
  const files = options.files ?? new FileService({ connections, metadata, logger });

  // The allowlist is validated at boot, not at first use: a typo in
  // BEDROCK_ALLOWED_MODELS should fail the deployment, not the first agent run.
  const models = options.models ?? ModelFactory.fromEnv(env, logger);
  const agents = options.agents ?? new AgentService({ connections, metadata, models, logger });
  const threads = options.threads ?? new ThreadService({ connections, logger });
  const agentFactory =
    options.agentFactory ??
    new AgentFactory({ connections, recordEngine, metadata, models, logger });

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
    stage: optionalEnv('BMSCORE_STAGE', 'dev', env),
    region: optionalEnv('AWS_REGION', 'af-south-1', env),
    provisioningStateMachineArn: env.TENANT_PROVISIONING_STATE_MACHINE_ARN,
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
