/**
 * The SQS consumer loop (plan.md §37, line 1521).
 *
 * Long polling rather than a timer: `WaitTimeSeconds: 20` means an idle worker makes
 * three requests a minute instead of sixty, and a message that arrives is picked up
 * immediately rather than at the next tick.
 *
 * There is no retry logic here on purpose. A handler that throws simply does not delete
 * its message, so SQS redelivers it when the visibility timeout lapses and parks it in
 * the DLQ after `maxReceiveCount` attempts. Re-implementing that in the process would
 * duplicate what the queue already does correctly, and would lose the attempt count that
 * makes the DLQ work.
 */
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { createSqsClient, type QueueMessage } from '@bmscore/events';
import type { WorkerContext } from './context.js';
import { handleMessage } from './handlers.js';

export interface QueueConsumerOptions {
  context: WorkerContext;
  queueUrl: string;
  client?: SQSClient;
  /** Messages per receive. FIFO delivers a batch from one message group at a time. */
  batchSize?: number;
  waitTimeSeconds?: number;
}

export class QueueConsumer {
  private readonly client: SQSClient;
  private readonly context: WorkerContext;
  private readonly queueUrl: string;
  private readonly batchSize: number;
  private readonly waitTimeSeconds: number;
  private running = false;
  private loop?: Promise<void>;

  constructor(options: QueueConsumerOptions) {
    this.context = options.context;
    this.queueUrl = options.queueUrl;
    this.client = options.client ?? createSqsClient(process.env, options.context.region);
    this.batchSize = options.batchSize ?? 10;
    this.waitTimeSeconds = options.waitTimeSeconds ?? 20;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
    this.context.logger.info('queue consumer started', { queue_url: this.queueUrl });
  }

  /**
   * Stops polling and waits for the in-flight batch.
   *
   * ECS sends SIGTERM and waits before SIGKILL. Letting the current batch finish means
   * its messages are deleted rather than redelivered — the work is idempotent either
   * way, but redelivering work that already succeeded is pure waste.
   */
  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        const received = await this.client.send(
          new ReceiveMessageCommand({
            QueueUrl: this.queueUrl,
            MaxNumberOfMessages: this.batchSize,
            WaitTimeSeconds: this.waitTimeSeconds,
          }),
        );

        for (const message of received.Messages ?? []) {
          if (!this.running) break;
          await this.consume(message);
        }
      } catch (error) {
        // A receive failure is usually a credential or network problem, and retrying
        // instantly would spin. Back off enough to matter, little enough to recover.
        this.context.logger.error('failed to receive from queue', { error });
        await delay(5_000);
      }
    }
  }

  private async consume(message: Message): Promise<void> {
    if (!message.Body || !message.ReceiptHandle) return;

    let parsed: QueueMessage;
    try {
      parsed = JSON.parse(message.Body) as QueueMessage;
    } catch (error) {
      // Unparseable bodies never become parseable. Deleting is better than letting one
      // poison message occupy a receive slot until it ages out.
      this.context.logger.error('discarding unparseable queue message', {
        message_id: message.MessageId,
        error,
      });
      await this.deleteMessage(message.ReceiptHandle);
      return;
    }

    try {
      await handleMessage(this.context, parsed);
      await this.deleteMessage(message.ReceiptHandle);
    } catch (error) {
      // Left on the queue deliberately — SQS redelivers, then the DLQ catches it.
      this.context.logger.error('queue message handler failed; leaving for redelivery', {
        message_id: message.MessageId,
        message_type: parsed.type,
        tenant_id: parsed.tenantId,
        error,
      });
    }
  }

  private async deleteMessage(receiptHandle: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: receiptHandle }),
      );
    } catch (error) {
      // The work is done; failing to delete only means it will be redelivered and
      // handled idempotently a second time.
      this.context.logger.warn('could not delete handled message', { error });
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
