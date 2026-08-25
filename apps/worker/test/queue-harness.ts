/**
 * A throwaway FIFO queue and dead-letter queue per test, against ElasticMQ.
 *
 * The same reasoning as `packages/records/test/test-db.ts`: redelivery, attempt counting
 * and dead-lettering are things *SQS* does, and a fake client would only prove we called
 * `deleteMessage` when we meant to — not that a message we declined to delete actually
 * comes back, nor that it stops coming back after `maxReceiveCount`. Those are the
 * properties Phase 6 asks about.
 *
 * `scripts/elasticmq.conf` declares the real queue with production's numbers — a five
 * minute visibility timeout — which is correct for running the worker and useless for
 * testing redelivery. So each test creates its own queue with a visibility timeout
 * measured in seconds. This mirrors production the same way a throwaway database does:
 * application code still never creates a queue, only tests do.
 */
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { randomBytes } from 'node:crypto';

const ENDPOINT = process.env.SQS_ENDPOINT ?? 'http://localhost:9324';

const UNREACHABLE =
  `Cannot reach ElasticMQ at ${ENDPOINT}.\n` +
  `The @bmscore/worker queue suites exercise real SQS semantics and need it. Start it with:\n\n` +
  `    pnpm dev:up\n`;

export interface TestQueue {
  client: SQSClient;
  queueUrl: string;
  dlqUrl: string;
  /** Seconds a received message stays invisible. Kept small so redelivery is testable. */
  visibilityTimeoutSeconds: number;
  maxReceiveCount: number;
  send(body: unknown, groupId?: string): Promise<void>;
  /** Sends a body verbatim, for proving what happens to one that will never parse. */
  sendRaw(body: string, groupId?: string): Promise<void>;
  /** Messages currently sitting in the dead-letter queue. */
  drainDlq(): Promise<unknown[]>;
  approximateVisible(): Promise<number>;
  teardown(): Promise<void>;
}

export interface TestQueueOptions {
  visibilityTimeoutSeconds?: number;
  maxReceiveCount?: number;
}

export async function createTestQueue(
  label: string,
  options: TestQueueOptions = {},
): Promise<TestQueue> {
  const visibilityTimeoutSeconds = options.visibilityTimeoutSeconds ?? 2;
  const maxReceiveCount = options.maxReceiveCount ?? 2;

  const client = new SQSClient({
    region: 'af-south-1',
    endpoint: ENDPOINT,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });

  const suffix = randomBytes(5).toString('hex');
  const base = `test-${label}-${suffix}`.toLowerCase().slice(0, 60);

  let dlqUrl: string;
  try {
    const dlq = await client.send(
      new CreateQueueCommand({
        QueueName: `${base}-dlq.fifo`,
        Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' },
      }),
    );
    dlqUrl = dlq.QueueUrl!;
  } catch (error) {
    throw new Error(UNREACHABLE, { cause: error });
  }

  // ElasticMQ resolves a redrive policy by queue *name*, not by ARN, and accepts the ARN
  // form too; the name is what works across both, so that is what is sent.
  const dlqArn = await queueArn(client, dlqUrl);

  const main = await client.send(
    new CreateQueueCommand({
      QueueName: `${base}.fifo`,
      Attributes: {
        FifoQueue: 'true',
        ContentBasedDeduplication: 'false',
        VisibilityTimeout: String(visibilityTimeoutSeconds),
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqArn,
          maxReceiveCount,
        }),
      },
    }),
  );
  const queueUrl = main.QueueUrl!;

  let sequence = 0;

  return {
    client,
    queueUrl,
    dlqUrl,
    visibilityTimeoutSeconds,
    maxReceiveCount,

    async send(body: unknown, groupId = 'default') {
      await this.sendRaw(JSON.stringify(body), groupId);
    },

    async sendRaw(body: string, groupId = 'default') {
      sequence += 1;
      await client.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: body,
          MessageGroupId: groupId,
          MessageDeduplicationId: `${suffix}-${String(sequence)}`,
        }),
      );
    },

    async drainDlq() {
      const received = await client.send(
        new ReceiveMessageCommand({
          QueueUrl: dlqUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 0,
        }),
      );
      return (received.Messages ?? []).map((message) => JSON.parse(message.Body ?? '{}'));
    },

    async approximateVisible() {
      const attributes = await client.send(
        new GetQueueAttributesCommand({
          QueueUrl: queueUrl,
          AttributeNames: ['ApproximateNumberOfMessages'],
        }),
      );
      return Number(attributes.Attributes?.ApproximateNumberOfMessages ?? '0');
    },

    async teardown() {
      await Promise.allSettled([
        client.send(new PurgeQueueCommand({ QueueUrl: queueUrl })),
        client.send(new PurgeQueueCommand({ QueueUrl: dlqUrl })),
      ]);
      await Promise.allSettled([
        client.send(new DeleteQueueCommand({ QueueUrl: queueUrl })),
        client.send(new DeleteQueueCommand({ QueueUrl: dlqUrl })),
      ]);
      client.destroy();
    },
  };
}

async function queueArn(client: SQSClient, queueUrl: string): Promise<string> {
  const attributes = await client.send(
    new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }),
  );
  const arn = attributes.Attributes?.QueueArn;
  if (!arn) throw new Error(`queue ${queueUrl} reported no ARN`);
  return arn;
}

/**
 * Polls `check` until it returns true, or the budget expires.
 *
 * The budget is generous on purpose. Every wait here is for real wall-clock SQS
 * behaviour — a visibility timeout lapsing, a redrive policy tripping — and `pnpm test`
 * runs this project alongside several others that are each hammering PostgreSQL. A
 * budget tuned for an idle machine makes the suite flaky under exactly the conditions
 * CI runs it in, and a flaky suite is one people learn to re-run rather than read.
 * Still well inside the 90s `testTimeout`, so a genuine hang still fails the test.
 */
export async function eventually(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 45_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`condition not met within ${String(timeoutMs)}ms`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
