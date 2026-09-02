/**
 * The channel module system (§2.29).
 *
 * A channel is a way for a person outside the platform to reach an agent inside it:
 * WhatsApp today, Slack and Telegram as adapters rather than as later architecture.
 *
 * ## Every method here exists because the three providers genuinely differ
 *
 * This interface was written against all three at once, not against WhatsApp with room
 * left over. Each method is a place where a shared implementation would have had a
 * `switch` in it:
 *
 * |            | WhatsApp Cloud                     | Slack                                | Telegram                        |
 * | ---------- | ---------------------------------- | ------------------------------------ | ------------------------------- |
 * | `verify`   | `X-Hub-Signature-256`, HMAC-SHA256 | `v0=` HMAC over `v0:{ts}:{body}`     | constant-time token equality    |
 * |            | over the raw body                  | plus a 5-minute window               | on a header                     |
 * | `handshake`| GET `hub.challenge`, `text/plain`  | POST `type: url_verification`        | none                            |
 * | `routeKey` | `phone_number_id`                  | `team_id` + `api_app_id`             | bot id                          |
 * | ack        | lenient                            | **3 seconds**                        | lenient                         |
 * | quirks     | 24-hour session window             | threads via `thread_ts`              | —                               |
 *
 * **Slack's three-second ack deadline is the architectural driver** for everything
 * downstream. An agent turn takes seconds; Slack would retry, then disable the endpoint.
 * So `apps/ingress` verifies, enqueues and returns 200 — it never does the work.
 *
 * ## `routeKey` returns OUR address, never the sender's
 *
 * This is the single most important line in the file. The endpoint table maps *our*
 * address to an organisation. Keying on the sender would turn the control plane into a
 * directory of every end customer's phone number across every tenant — in the one place
 * §2.25's erasure machinery cannot reach, because the control plane is not a tenant
 * database and erasure runs per tenant.
 *
 * ## `parse` returns an array
 *
 * One POST can carry many messages: Meta batches `entry[].changes[].value.messages[]`,
 * and a Slack event delivery can carry several. A signature returning one message would
 * silently drop the rest.
 */
import type { ChannelProvider } from './providers.js';

export interface ChannelDescriptor {
  key: ChannelProvider;
  label: string;
  /** False for an adapter that is written but not shipped. Rendered honestly in the UI. */
  available: boolean;
  /**
   * Whether outbound messages are limited to pre-approved templates outside a session
   * window. True for WhatsApp: 24 hours from the customer's last message, after which
   * free-form text is rejected by Meta.
   */
  sessionWindowHours?: number;
}

/** Headers as they arrive, lower-cased by the HTTP server. */
export type ChannelHeaders = Record<string, string | undefined>;

export interface HandshakeRequest {
  method: 'GET' | 'POST';
  query: Record<string, string | undefined>;
  body: unknown;
}

export interface HandshakeResponse {
  status: number;
  contentType: string;
  body: string;
}

/**
 * One inbound message, normalised.
 *
 * `from` is the sender's provider-side address. It is carried through to the worker so a
 * `linked` channel can match it against a contact — and it is **never** an identity: the
 * actor for everything that follows is the channel, not the person (§2.29).
 */
export interface InboundMessage {
  /** The provider's own id, used for the `UNIQUE (channel_id, provider_message_id)` guard. */
  providerMessageId: string;
  from: string;
  text: string;
  /** Slack's `thread_ts`, where a provider has a thread concept. */
  providerThreadId?: string;
  /** Epoch milliseconds, as the provider reported it. */
  sentAt?: number;
}

export interface SendTarget {
  /** Our address on the provider — the same value `routeKey` extracts. */
  routeKey: string;
  /** The recipient's provider-side address. */
  to: string;
  providerThreadId?: string;
}

export interface OutboundMessage {
  text: string;
}

export interface ChannelAdapter {
  readonly descriptor: ChannelDescriptor;

  /**
   * Whether this request really came from the provider.
   *
   * Takes the **raw body** as a `Buffer`, never a parsed object: re-serialising JSON
   * changes the bytes and therefore the signature. `apps/ingress` captures the raw body
   * before any parse for this reason alone.
   *
   * The secret is **platform-level, not per-tenant** — a Meta app secret and a Slack
   * signing secret are properties of the app, not of the customer — so ingress needs no
   * per-tenant secret at all, which is what lets it hold three grants and no database.
   */
  verify(raw: Buffer, headers: ChannelHeaders, secret: string): boolean;

  /**
   * The provider's endpoint-verification exchange, or `null` when this is a real message.
   *
   * Returned as a response rather than performed, so ingress stays the only thing that
   * writes to the socket.
   */
  handshake(request: HandshakeRequest): HandshakeResponse | null;

  /** OUR address on the provider. See the header. */
  routeKey(body: unknown): string | null;

  parse(body: unknown): InboundMessage[];
}

/** The outbound half, which only `apps/egress` may hold — it needs a route out. */
export interface ChannelSender {
  send(target: SendTarget, message: OutboundMessage, credential: string): Promise<void>;
}

export class ChannelError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ChannelError';
  }
}
