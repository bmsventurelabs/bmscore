/**
 * Event publishing (plan.md §20 lines 900-906, §21 lines 910-940).
 *
 * One shared FIFO queue, as line 912 directs. The publisher is an interface with three
 * implementations because the three environments genuinely differ: production sends to
 * SQS, local development has no SQS, and tests want to assert on what was sent.
 */
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { optionalEnv, type Logger } from '@bmscore/shared';
import { messageDeduplicationId, messageGroupId, type QueueMessage } from './types.js';

export interface EventPublisher {
  publish(message: QueueMessage): Promise<void>;
}

export interface SqsEventPublisherOptions {
  queueUrl: string;
  client?: SQSClient;
  region?: string;
  logger?: Logger;
}

/**
 * An SQS client, pointed at a local emulator when one is configured.
 *
 * Exactly the shape `createDynamoDocumentClient` already uses for DynamoDB Local: the
 * SDK, the commands and the code paths are the production ones, and only the endpoint
 * differs. That is what keeps local development meaningful (plan.md §53) without a
 * second implementation of the messaging layer to keep in step.
 */
export function createSqsClient(env: NodeJS.ProcessEnv = process.env, region?: string): SQSClient {
  /** Set to `http://localhost:9324` by docker-compose to target ElasticMQ. */
  const endpoint = env.SQS_ENDPOINT;

  return new SQSClient({
    region: region ?? optionalEnv('AWS_REGION', 'af-south-1', env),
    ...(endpoint
      ? {
          endpoint,
          // ElasticMQ ignores these, but the SDK still requires a credential chain.
          credentials: {
            accessKeyId: optionalEnv('AWS_ACCESS_KEY_ID', 'local', env),
            secretAccessKey: optionalEnv('AWS_SECRET_ACCESS_KEY', 'local', env),
          },
        }
      : {}),
  });
}

export class SqsEventPublisher implements EventPublisher {
  private readonly client: SQSClient;
  private readonly queueUrl: string;
  private readonly logger?: Logger;

  constructor(options: SqsEventPublisherOptions) {
    this.client = options.client ?? createSqsClient(process.env, options.region);
    this.queueUrl = options.queueUrl;
    this.logger = options.logger;
  }

  async publish(message: QueueMessage): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
        MessageGroupId: messageGroupId(message),
        MessageDeduplicationId: messageDeduplicationId(message),
      }),
    );

    this.logger?.debug('published event', {
      tenant_id: message.tenantId,
      message_type: message.type,
    });
  }
}

/**
 * Collects messages instead of sending them.
 *
 * Used by tests, and by local development when no in-process handler is wired up.
 */
export class InMemoryEventPublisher implements EventPublisher {
  readonly messages: QueueMessage[] = [];

  publish(message: QueueMessage): Promise<void> {
    this.messages.push(message);
    return Promise.resolve();
  }

  drain(): QueueMessage[] {
    return this.messages.splice(0, this.messages.length);
  }
}

/**
 * Hands each message straight to a handler, in process.
 *
 * This is the local-development path (plan.md §53 lines 2042-2070, which asks for the
 * simplest documented dev strategy rather than emulating AWS). It is deliberately *not*
 * a queue: there is no retry, no visibility timeout and no DLQ, so a handler that throws
 * surfaces the error to the caller rather than silently redelivering. That difference is
 * the point — local development should show a failure immediately, and the behaviour
 * that only a real queue can provide is what plan.md line 2072 reserves for real AWS
 * integration tests.
 *
 * The handler runs detached from the caller's promise so that publishing keeps the
 * post-commit "never block, never throw" contract the SQS path has.
 */
export class InProcessEventPublisher implements EventPublisher {
  constructor(
    private readonly handler: (message: QueueMessage) => Promise<void>,
    private readonly logger?: Logger,
  ) {}

  publish(message: QueueMessage): Promise<void> {
    void this.handler(message).catch((error: unknown) => {
      this.logger?.error('in-process event handler failed', {
        tenant_id: message.tenantId,
        message_type: message.type,
        error,
      });
    });
    return Promise.resolve();
  }
}
