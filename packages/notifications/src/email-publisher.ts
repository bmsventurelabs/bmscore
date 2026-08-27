/**
 * Email publishing — the VPC's only way to cause an email to be sent.
 *
 * ## Why this is a queue and not an HTTP call
 *
 * `network-stack.ts` sets `natGateways: 0`, and api, web and worker all run
 * `PRIVATE_ISOLATED` with `assignPublicIp: false`. **No task in this platform can reach
 * `api.resend.com`**, and that is the point rather than an obstacle — §2.1 chose Bedrock
 * over OpenRouter precisely to avoid paying for a NAT gateway, and adding one to send
 * email would give every task in the VPC general internet egress as a side effect.
 *
 * So the boundary is SQS, whose interface endpoint already exists. A VPC task publishes;
 * a Lambda with **no VPC attachment at all** consumes and calls the provider. Invariant
 * 9 is untouched, because the thing with egress has no route into the VPC either.
 *
 * The honest cost, stated once so nobody rediscovers it: **email is asynchronous only.**
 * There is no send-and-await, no synchronous failure, and no way for a request handler
 * to tell a user "we could not send that". A caller learns the outcome from the send log
 * or not at all.
 *
 * ## Standard queue, not the FIFO one
 *
 * A separate queue from `workflow-events`, deliberately. Email needs no per-record
 * ordering, and putting it on the FIFO queue would serialise every message behind record
 * events in the same message group and couple delivery to the worker's health. Two
 * queues is the cheaper coupling.
 *
 * Three implementations for the same reason `EventPublisher` has three: production sends
 * to SQS, local development has no SQS, and tests want to assert on what was sent.
 */
import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { newId, type Logger } from '@bmscore/shared';
import { EmailMessageSchema, type EmailMessage, type EmailTemplateKey } from './types.js';

export interface EmailPublisher {
  publish(message: EmailMessage): Promise<void>;
}

/**
 * Builds a message, generating the id and the timestamp.
 *
 * A helper rather than a constructor on the message so a caller cannot forget the id —
 * which is the SQS deduplication key and the send log's partition key, and therefore the
 * only thing standing between an ambiguous publish failure and two identical emails.
 */
export function emailMessage(input: {
  templateKey: EmailTemplateKey;
  to: string;
  variables?: Record<string, string>;
  organisationId?: string;
  now?: Date;
}): EmailMessage {
  return EmailMessageSchema.parse({
    message_id: newId(),
    template_key: input.templateKey,
    to: input.to,
    variables: input.variables ?? {},
    ...(input.organisationId ? { organisation_id: input.organisationId } : {}),
    queued_at: (input.now ?? new Date()).toISOString(),
  });
}

export interface SqsEmailPublisherOptions {
  queueUrl: string;
  client: SQSClient;
  logger?: Logger;
}

export class SqsEmailPublisher implements EmailPublisher {
  private readonly client: SQSClient;
  private readonly queueUrl: string;
  private readonly logger?: Logger;

  constructor(options: SqsEmailPublisherOptions) {
    this.client = options.client;
    this.queueUrl = options.queueUrl;
    this.logger = options.logger;
  }

  async publish(message: EmailMessage): Promise<void> {
    // No MessageGroupId or MessageDeduplicationId: this is a standard queue, and both
    // are rejected on one. Deduplication is the sender's job instead — it writes the
    // send log keyed by `message_id` and skips a message already marked `sent`.
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
      }),
    );

    this.logger?.debug('published email', {
      message_id: message.message_id,
      template_key: message.template_key,
    });
  }
}

/** Collects messages instead of sending them. Used by tests. */
export class InMemoryEmailPublisher implements EmailPublisher {
  readonly messages: EmailMessage[] = [];

  publish(message: EmailMessage): Promise<void> {
    this.messages.push(message);
    return Promise.resolve();
  }

  drain(): EmailMessage[] {
    return this.messages.splice(0, this.messages.length);
  }
}

/**
 * Hands each message straight to a handler, in process.
 *
 * The local-development path, matching `InProcessEventPublisher` exactly — including its
 * deliberate omissions. There is no retry, no visibility timeout and no DLQ, so a
 * handler that throws surfaces immediately rather than silently redelivering. That
 * difference is the feature: locally you want to see the failure now.
 *
 * The handler runs detached from the caller's promise, so publishing keeps the "never
 * block, never throw" contract the SQS path has. A request must not fail because an
 * email could not be composed.
 */
export class InProcessEmailPublisher implements EmailPublisher {
  constructor(
    private readonly handler: (message: EmailMessage) => Promise<void>,
    private readonly logger?: Logger,
  ) {}

  publish(message: EmailMessage): Promise<void> {
    void this.handler(message).catch((error: unknown) => {
      this.logger?.error('in-process email handler failed', {
        message_id: message.message_id,
        template_key: message.template_key,
        error,
      });
    });
    return Promise.resolve();
  }
}

/**
 * Drops every message, loudly.
 *
 * For a deployment where the notifications queue is not configured — which is a real
 * state, not a hypothetical: the API boots before anybody has put a Resend key in
 * Secrets Manager. Refusing to start over it would make email a hard dependency of the
 * whole API, which is a much worse failure than mail that is not sent yet.
 */
export class NoopEmailPublisher implements EmailPublisher {
  constructor(private readonly logger?: Logger) {}

  publish(message: EmailMessage): Promise<void> {
    this.logger?.warn('email dropped: no notifications queue is configured', {
      message_id: message.message_id,
      template_key: message.template_key,
      to: message.to,
    });
    return Promise.resolve();
  }
}
