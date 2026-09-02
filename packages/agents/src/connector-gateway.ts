/**
 * How the agent tier reaches a connector: over HTTP, to `apps/egress`, and never
 * directly.
 *
 * ## The whole point of the indirection
 *
 * `apps/api` and `apps/worker` carry `appSecurityGroup`, which may open a socket to every
 * tenant Aurora cluster. They have **no route to the internet**, and that is not an
 * accident to be worked around — it is what makes a prompt injection reaching an agent
 * unable to exfiltrate anything, however convincing the message was (§2.28).
 *
 * So the process that decides *whether* a connector call is allowed and the process that
 * *makes* it are deliberately different, and they are separated by a network boundary
 * that IAM and security groups enforce rather than by a code convention. Anything here
 * that started calling a provider directly would need the API to be given egress, which
 * is a change to the platform's security model and not a refactor.
 *
 * ## Authorisation happens here, on this side
 *
 * `PermissionSet.assertCanUseConnector` runs in the caller before this client is touched.
 * Egress trusts what it is told, because none of the five facts §1.5 requires — tenant,
 * workspace, user, agent, permission — exists in that process. A second, weaker check
 * over there would look like authorisation and would eventually be used as an excuse to
 * remove the real one.
 */
import { ServiceUnavailableError, BadRequestError, type Logger } from '@bmscore/shared';

/**
 * The narrow interface the agent tools depend on: make one call.
 *
 * Deliberately smaller than `EgressClient`. A tool has no business starting an OAuth
 * flow, and a type that could would eventually be used to.
 */
/**
 * What a connector call returns, which is a result **and possibly a new credential**.
 *
 * Egress cannot persist anything, so when it refreshes an expired token the re-sealed
 * blob comes back here for the caller to write. Ignoring it is not a cosmetic omission:
 * Xero rotates the refresh token and invalidates the old one the moment it is used, so a
 * caller that drops this has permanently disconnected that tenant, and the symptom
 * appears an hour later as an unexplained 400.
 */
export interface ConnectorCallResult {
  result: unknown;
  /** Present only when the credential was refreshed during this call. */
  credential?: string;
  credentialKeyId?: string;
}

export interface ConnectorGateway {
  call(input: {
    organisationId: string;
    connectorKey: string;
    operationKey: string;
    args: unknown;
    /** The sealed credential, read from the tenant database by the caller. */
    credential: string;
  }): Promise<ConnectorCallResult>;
}

/**
 * Everything `apps/api` needs from egress, which is the connect flow as well as calls.
 *
 * Note what `exchange` returns and what it does not: a remote id and a display name, and
 * **no token**. The token is written to Secrets Manager by egress and never travels back
 * — see `apps/egress/src/credentials.ts` for why that boundary is where it is.
 */
export interface EgressClient extends ConnectorGateway {
  authorizeUrl(connectorKey: string, state: string, redirectUri: string): Promise<{ url: string }>;
  exchange(
    organisationId: string,
    connectorKey: string,
    code: string,
    redirectUri: string,
  ): Promise<{
    remoteId: string | null;
    remoteName: string | null;
    /** Sealed. The API stores this and has no key to open it. */
    credential: string;
    credentialKeyId: string;
  }>;
  /**
   * Stores a pasted outbound channel credential.
   *
   * The one credential that passes through `apps/api`, because Meta issues a WhatsApp
   * access token in a dashboard rather than through an OAuth exchange — see the route in
   * `apps/egress/src/channel-routes.ts`. The API forwards it and stores nothing.
   */
  sealChannelCredential(
    organisationId: string,
    provider: string,
    accessToken: string,
  ): Promise<{ credential: string; credentialKeyId: string }>;
}

export interface HttpConnectorGatewayOptions {
  baseUrl: string;
  /** Injected by tests. Defaults to the global. */
  fetchImpl?: typeof fetch;
  /**
   * A person is waiting on the other end of an agent turn, and an accounting API can be
   * slow. Longer than the platform's other internal calls, shorter than anything that
   * would let one hung provider hold an agent run open indefinitely.
   */
  timeoutMs?: number;
  logger?: Logger;
}

export class HttpConnectorGateway implements EgressClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly logger: Logger | undefined;

  constructor(options: HttpConnectorGatewayOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.logger = options.logger;
  }

  /**
   * Builds a gateway when one is configured, and `undefined` when it is not.
   *
   * `undefined` is a working state, not a failure: `buildTools` then offers no connector
   * tools at all, which is the honest outcome — better than a tool that fails when the
   * model reaches for it. `tool-registry.ts` already handles the workflow engine that
   * way, and this follows it.
   */
  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    logger?: Logger,
  ): HttpConnectorGateway | undefined {
    const baseUrl = env.EGRESS_BASE_URL?.trim();
    if (!baseUrl) return undefined;
    return new HttpConnectorGateway({ baseUrl, ...(logger ? { logger } : {}) });
  }

  async authorizeUrl(
    connectorKey: string,
    state: string,
    redirectUri: string,
  ): Promise<{ url: string }> {
    return this.post<{ url: string }>('/connectors/authorize-url', {
      connector: connectorKey,
      state,
      redirectUri,
    });
  }

  async exchange(organisationId: string, connectorKey: string, code: string, redirectUri: string) {
    return this.post<{
      remoteId: string | null;
      remoteName: string | null;
      credential: string;
      credentialKeyId: string;
    }>('/connectors/exchange', { organisationId, connector: connectorKey, code, redirectUri });
  }

  async sealChannelCredential(organisationId: string, provider: string, accessToken: string) {
    return this.put<{ credential: string; credentialKeyId: string }>('/channels/credential', {
      organisationId,
      provider,
      accessToken,
    });
  }

  async call(input: {
    organisationId: string;
    connectorKey: string;
    operationKey: string;
    args: unknown;
    credential: string;
  }): Promise<ConnectorCallResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/connectors/call`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organisationId: input.organisationId,
          connector: input.connectorKey,
          operation: input.operationKey,
          args: input.args ?? {},
          credential: input.credential,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      throw new ServiceUnavailableError(
        `Could not reach the connector service: ${(error as Error).message}`,
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();

    if (!response.ok) {
      const message = parseErrorMessage(text);
      this.logger?.warn('connector call failed', {
        connector: input.connectorKey,
        operation: input.operationKey,
        status: response.status,
      });
      // 5xx is the provider or the transport; 4xx is this request. The agent is told
      // which, because "Xero is unavailable" and "there is no such invoice" lead a model
      // to do completely different things next.
      throw response.status >= 500
        ? new ServiceUnavailableError(message)
        : new BadRequestError(message);
    }

    const parsed = JSON.parse(text) as ConnectorCallResult;
    return {
      result: parsed.result,
      ...(parsed.credential
        ? { credential: parsed.credential, credentialKeyId: parsed.credentialKeyId }
        : {}),
    };
  }

  private put<T>(path: string, body: unknown): Promise<T> {
    return this.send<T>('PUT', path, body);
  }

  /** One POST to egress, with the timeout and the error mapping the call path uses. */
  private post<T>(path: string, body: unknown): Promise<T> {
    return this.send<T>('POST', path, body);
  }

  private async send<T>(method: 'POST' | 'PUT', path: string, body: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw new ServiceUnavailableError(
        `Could not reach the connector service: ${(error as Error).message}`,
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    if (!response.ok) {
      const message = parseErrorMessage(text);
      throw response.status >= 500
        ? new ServiceUnavailableError(message)
        : new BadRequestError(message);
    }
    return JSON.parse(text) as T;
  }
}

function parseErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } };
    return parsed.error?.message ?? 'The connector call failed';
  } catch {
    return 'The connector call failed';
  }
}
