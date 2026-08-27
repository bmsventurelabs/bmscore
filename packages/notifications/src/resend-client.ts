/**
 * The Resend HTTP API, called with `fetch` rather than the `resend` SDK.
 *
 * Three reasons, in order of how much they matter:
 *
 *   1. **The surface is one POST.** The SDK wraps `POST /emails` in a client, a builder
 *      and a types package; we use one endpoint and already have the types.
 *   2. **This runs in a Lambda image.** Every dependency is bytes in the image and
 *      milliseconds of cold start, on the one code path a person is waiting for when
 *      they are staring at a signup form.
 *   3. **A provider swap should be one file.** `EmailProvider` is the seam. Nothing
 *      outside this file knows the provider's name, which is what `ModelFactory` does
 *      for Bedrock and for the same reason.
 *
 * Failures are classified rather than rethrown raw, because the sender has to decide
 * whether to let SQS redeliver. A 5xx or a network error is worth retrying; a 422 for a
 * malformed address will fail identically forever and belongs in the DLQ on the first
 * attempt, not the fifth.
 */
import type { Logger } from '@bmscore/shared';

export interface OutboundEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
}

export interface SentEmail {
  /** The provider's id, which is what a bounce webhook will name. */
  providerMessageId: string;
}

export interface EmailProvider {
  send(email: OutboundEmail): Promise<SentEmail>;
}

/**
 * A send that failed, and whether trying again could ever help.
 *
 * `retryable` is the field the sender acts on: it decides between letting the message
 * back onto the queue and parking it in the DLQ immediately.
 */
export class EmailSendError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'EmailSendError';
  }
}

export interface ResendClientOptions {
  apiKey: string;
  logger?: Logger;
  /** Injected by tests. Defaults to the global. */
  fetchImpl?: typeof fetch;
  /** Milliseconds before a send is abandoned. */
  timeoutMs?: number;
}

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export class ResendEmailProvider implements EmailProvider {
  private readonly apiKey: string;
  private readonly logger?: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: ResendClientOptions) {
    this.apiKey = options.apiKey;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    // Shorter than the queue's visibility timeout by a wide margin, so a hung provider
    // fails and is redelivered rather than holding the message invisible until SQS
    // decides for us.
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async send(email: OutboundEmail): Promise<SentEmail> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: email.from,
          to: [email.to],
          subject: email.subject,
          html: email.html,
          text: email.text,
          ...(email.replyTo ? { reply_to: [email.replyTo] } : {}),
        }),
        signal: controller.signal,
      });
    } catch (error) {
      // A timeout, a DNS failure or a reset connection. All worth another attempt, and
      // none of them says anything about whether the message itself is valid.
      throw new EmailSendError(
        `Could not reach the email provider: ${(error as Error).message}`,
        true,
      );
    } finally {
      clearTimeout(timer);
    }

    const body = (await response.text()) || '{}';

    if (!response.ok) {
      // 429 and 5xx resolve on their own; 4xx will not. Rate limiting is grouped with
      // the retryable ones deliberately — it is the one 4xx that means "later", not
      // "never".
      const retryable = response.status === 429 || response.status >= 500;
      throw new EmailSendError(
        `Email provider returned ${String(response.status)}: ${body.slice(0, 500)}`,
        retryable,
        response.status,
      );
    }

    const parsed = JSON.parse(body) as { id?: string };
    if (!parsed.id) {
      // Accepted, but we cannot correlate a future bounce with this send. Worth sending
      // anyway; not worth pretending we know the id.
      this.logger?.warn('email provider accepted the message but returned no id');
      throw new EmailSendError('Email provider returned no message id', false);
    }

    return { providerMessageId: parsed.id };
  }
}

/**
 * Accepts everything and sends nothing, recording what it was asked to send.
 *
 * This is what local development and the tests use — the roadmap's "verifies locally
 * against ElasticMQ with a stubbed sender". It is also what a deployment with no
 * configured API key falls back to, which is the difference between a stage that boots
 * with email disabled and one that crash-loops until somebody fills in a secret.
 */
export class StubEmailProvider implements EmailProvider {
  readonly sent: OutboundEmail[] = [];

  constructor(private readonly logger?: Logger) {}

  send(email: OutboundEmail): Promise<SentEmail> {
    this.sent.push(email);
    this.logger?.info('stub email provider: not sending', {
      to: email.to,
      subject: email.subject,
    });
    return Promise.resolve({ providerMessageId: `stub-${String(this.sent.length)}` });
  }

  drain(): OutboundEmail[] {
    return this.sent.splice(0, this.sent.length);
  }
}
