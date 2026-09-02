/**
 * How the worker sends a reply back to WhatsApp: over HTTP, to `apps/egress`.
 *
 * The same boundary as `HttpConnectorGateway`, for the same reason. This process carries
 * `appSecurityGroup` and may open a socket to every tenant Aurora cluster; it has **no
 * route to the internet** and must never be given one (§2.28). `apps/egress` has the route
 * and no database.
 *
 * Which means the reply can fail after the agent run has already happened and been billed.
 * That is accepted rather than worked around: the outbound row is written before the send,
 * so a failed delivery is visible in the tenant's own data rather than only in a log. The
 * message is left on the queue on a throw, and SQS redelivers — at which point the inbound
 * `ON CONFLICT DO NOTHING` makes the retry a no-op, so a redelivery cannot produce a second
 * agent run. The cost of a failed send is therefore a missing reply, never a duplicate one.
 */
import { ServiceUnavailableError, type Logger } from '@bmscore/shared';

export interface OutboundChannelMessage {
  organisationId: string;
  provider: string;
  /** OUR address on the provider — what the reply is sent *from*. */
  routeKey: string;
  to: string;
  text: string;
  providerThreadId?: string;
  /** The sealed access token, read from the tenant database. Opaque to this process. */
  credential: string;
  /**
   * The reply ticket that arrived with the inbound message.
   *
   * Carried through unchanged. This process cannot mint one — only `apps/ingress` can,
   * and only for a sender whose message it verified — so a compromised worker cannot
   * address a reply to anybody who did not write in first.
   */
  replyTicket: string;
}

export interface ChannelSenderClient {
  send(message: OutboundChannelMessage): Promise<void>;
}

export class HttpChannelSender implements ChannelSenderClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly logger: Logger | undefined;

  constructor(options: {
    baseUrl: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    logger?: Logger;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.logger = options.logger;
  }

  /** `undefined` where no egress service is configured — a working local state. */
  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    logger?: Logger,
  ): HttpChannelSender | undefined {
    const baseUrl = env.EGRESS_BASE_URL?.trim();
    if (!baseUrl) return undefined;
    return new HttpChannelSender({ baseUrl, ...(logger ? { logger } : {}) });
  }

  async send(message: OutboundChannelMessage): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/channels/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(message),
        signal: controller.signal,
      });
    } catch (error) {
      throw new ServiceUnavailableError(
        `Could not reach the egress service to deliver a reply: ${(error as Error).message}`,
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const body = (await response.text()).slice(0, 500);
      this.logger?.error('channel reply rejected by egress', {
        provider: message.provider,
        status: response.status,
      });
      throw new ServiceUnavailableError(
        `Egress refused the reply (${String(response.status)}): ${body}`,
      );
    }
  }
}
