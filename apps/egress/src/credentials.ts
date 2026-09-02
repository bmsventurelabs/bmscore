/**
 * Connector credential storage — Secrets Manager, and nothing else.
 *
 * ## Why this lives in egress and not in the API
 *
 * An OAuth code exchange is a network call to the provider, and `apps/egress` is the only
 * process with a route to the internet. So the token necessarily materialises here. The
 * question is whether it then travels *back* to the API to be written, or is written from
 * here.
 *
 * It is written from here, and the reason is §2.28. The API task carries
 * `appSecurityGroup` and is granted `secret:bmscore/<stage>/tenant/*` — the prefix holding
 * **tenant database passwords**. Routing provider tokens through that process buys nothing
 * and puts live third-party credentials in the tier that also holds the keys to every
 * tenant's data. The API never sees a token; it asks egress to connect, and later asks
 * egress to call.
 *
 * ## The path is not the tenant path, and that is the whole point
 *
 *     bmscore/<stage>/connector/<organisationId>/<provider>   ← egress, read + write
 *     bmscore/<stage>/tenant/<...>                            ← every app task, read
 *
 * `grantConnectorSecrets` in `shared-compute-stack.ts` grants the first and only the
 * first. Nothing in this file can reach the second, and nothing should make it able to.
 */
import {
  CreateSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  ResourceNotFoundException,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { NotFoundError, isLocalMode, optionalEnv, type Logger } from '@bmscore/shared';
import type { StoredCredential } from '@bmscore/connectors';

export interface CredentialStore {
  read(organisationId: string, provider: string): Promise<StoredCredential>;
  write(organisationId: string, provider: string, credential: StoredCredential): Promise<void>;
}

export function connectorSecretName(
  stage: string,
  organisationId: string,
  provider: string,
): string {
  return `bmscore/${stage}/connector/${organisationId}/${provider}`;
}

export class SecretsManagerCredentialStore implements CredentialStore {
  constructor(
    private readonly client: SecretsManagerClient,
    private readonly stage: string,
    private readonly logger?: Logger,
  ) {}

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    logger?: Logger,
  ): SecretsManagerCredentialStore {
    return new SecretsManagerCredentialStore(
      new SecretsManagerClient({ region: optionalEnv('AWS_REGION', 'af-south-1', env) }),
      optionalEnv('BMSCORE_STAGE', 'dev', env),
      logger,
    );
  }

  async read(organisationId: string, provider: string): Promise<StoredCredential> {
    const name = connectorSecretName(this.stage, organisationId, provider);
    try {
      const result = await this.client.send(new GetSecretValueCommand({ SecretId: name }));
      if (!result.SecretString) {
        throw new NotFoundError(`Connector credential ${provider} is empty`);
      }
      return JSON.parse(result.SecretString) as StoredCredential;
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        // Deliberately does not echo the secret name — it contains the organisation id,
        // and this message can reach a model's context by way of a tool error.
        throw new NotFoundError(`This organisation has no ${provider} connection`);
      }
      throw error;
    }
  }

  /**
   * Upsert. `PutSecretValue` fails on a secret that does not exist and `CreateSecret`
   * fails on one that does, so both are tried in the order that is right for the common
   * case — a refresh writing over an existing credential.
   */
  async write(
    organisationId: string,
    provider: string,
    credential: StoredCredential,
  ): Promise<void> {
    const name = connectorSecretName(this.stage, organisationId, provider);
    const SecretString = JSON.stringify(credential);

    try {
      await this.client.send(new PutSecretValueCommand({ SecretId: name, SecretString }));
      return;
    } catch (error) {
      if (!(error instanceof ResourceNotFoundException)) throw error;
    }

    this.logger?.info('creating connector secret', { provider });
    await this.client.send(
      new CreateSecretCommand({
        Name: name,
        SecretString,
        Description: `bmscore ${provider} connector credential`,
        Tags: [
          { Key: 'bmscore:stage', Value: this.stage },
          { Key: 'bmscore:managed-by', Value: 'egress' },
        ],
      }),
    );
  }
}

/**
 * An in-memory store for local development.
 *
 * Guarded exactly the way `localEmailProvider` is
 * (`packages/notifications/src/local-provider.ts`): it refuses to construct outside
 * `BMSCORE_RUNTIME_MODE=local`. §1.8 is the reason the check is here on the *read* side
 * rather than only at the call site — trusting that only gated code ever selects this is
 * how a development shortcut reaches production.
 *
 * Credentials do not survive a restart, which is correct: a local connector credential is
 * a developer's own sandbox token and re-authorising is a browser round trip.
 */
export class InMemoryCredentialStore implements CredentialStore {
  private readonly entries = new Map<string, StoredCredential>();

  constructor(env: NodeJS.ProcessEnv = process.env) {
    if (!isLocalMode(env)) {
      throw new Error(
        'InMemoryCredentialStore is for local development only and requires ' +
          'BMSCORE_RUNTIME_MODE=local. Deployed egress tasks read from Secrets Manager.',
      );
    }
  }

  read(organisationId: string, provider: string): Promise<StoredCredential> {
    const found = this.entries.get(`${organisationId}:${provider}`);
    if (!found) {
      return Promise.reject(new NotFoundError(`This organisation has no ${provider} connection`));
    }
    return Promise.resolve(found);
  }

  write(organisationId: string, provider: string, credential: StoredCredential): Promise<void> {
    this.entries.set(`${organisationId}:${provider}`, credential);
    return Promise.resolve();
  }
}
