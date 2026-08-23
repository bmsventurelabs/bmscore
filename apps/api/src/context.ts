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
import { createLogger, isLocalMode, optionalEnv, type Logger } from '@bmscore/shared';

export interface AppContext {
  logger: Logger;
  controlPlane: ControlPlane;
  tokenVerifier: TokenVerifier;
  tenantResolver: TenantRuntimeResolver;
  connections: TenantConnectionManager;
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

  return {
    logger,
    controlPlane,
    tokenVerifier,
    tenantResolver,
    connections,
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
