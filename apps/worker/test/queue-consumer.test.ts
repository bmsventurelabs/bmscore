/**
 * What the queue does when the worker misbehaves (Phase 6: "SQS retries", "DLQ",
 * "worker crash/restart").
 *
 * `QueueConsumer` deliberately contains no retry logic — the file comment says so, and
 * the whole design rests on that being *correct*: a handler that throws simply does not
 * delete its message, and SQS is left to redeliver and eventually dead-letter it. That is
 * a claim about SQS, not about our code, so it is tested against a real queue.
 *
 * ElasticMQ stands in for SQS here for the same reason it does in development: same SDK,
 * same FIFO semantics, same redrive policy, only the endpoint differs (plan.md Appendix
 * D, "ElasticMQ joins docker-compose as the local SQS"). An in-process fake would have
 * left visibility timeouts, attempt counting and the DLQ untested until deployment, which
 * is exactly what that deviation was written to avoid.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@bmscore/shared';
import type { QueueMessage } from '@bmscore/events';
import type { WorkerContext } from '../src/context.js';
import { createTestQueue, eventually, type TestQueue } from './queue-harness.js';

/**
 * The handler is mocked so a test can decide what "the work failed" means. What is under
 * test is the consumer's contract with the queue, not what the handlers do — those have
 * their own suite.
 */
const handleMessage = vi.fn<(context: WorkerContext, message: QueueMessage) => Promise<void>>();
vi.mock('../src/handlers.js', () => ({
  handleMessage: (context: WorkerContext, message: QueueMessage) =>
    handleMessage(context, message),
}));

const { QueueConsumer } = await import('../src/queue-consumer.js');

let queue: TestQueue;

/** Only the logger is reachable from the consumer; everything else is the handler's. */
const context = {
  logger: createLogger({}, 'error', () => undefined),
  region: 'af-south-1',
} as unknown as WorkerContext;

function consumer(): InstanceType<typeof QueueConsumer> {
  return new QueueConsumer({
    context,
    queueUrl: queue.queueUrl,
    client: queue.client,
    // Long polling would make every test wait its full duration to notice a stop.
    waitTimeSeconds: 1,
    batchSize: 1,
  });
}

const message: QueueMessage = {
  type: 'record_event',
  tenantId: 'tnt_test',
  organisationId: 'org_test',
  eventId: 1,
  eventType: 'record.created',
  payload: { collection: 'work_orders', record_id: 'rec_1' },
} as QueueMessage;

beforeAll(async () => {
  queue = await createTestQueue('consumer', { visibilityTimeoutSeconds: 2, maxReceiveCount: 2 });
}, 60_000);

afterAll(async () => {
  await queue?.teardown();
});

beforeEach(() => {
  handleMessage.mockReset();
});

describe('SQS retries', () => {
  it('redelivers a message whose handler threw, and deletes it once it succeeds', async () => {
    handleMessage
      .mockRejectedValueOnce(new Error('tenant database was briefly unreachable'))
      .mockResolvedValue(undefined);

    await queue.send(message);
    const subject = consumer();
    subject.start();

    // The first attempt fails and the message is left behind on purpose; the second
    // attempt only happens because SQS made it visible again.
    await eventually(() => handleMessage.mock.calls.length >= 2);
    await subject.stop();

    expect(handleMessage.mock.calls[0]?.[1]).toMatchObject({ eventId: 1 });
    expect(handleMessage.mock.calls[1]?.[1]).toMatchObject({ eventId: 1 });
    await eventually(async () => (await queue.approximateVisible()) === 0);
  });

  it('deletes a message whose handler succeeded, so it is never seen twice', async () => {
    handleMessage.mockResolvedValue(undefined);

    await queue.send(message);
    const subject = consumer();
    subject.start();

    await eventually(() => handleMessage.mock.calls.length >= 1);
    // Long enough for a redelivery to have happened if the delete had not.
    await new Promise((resolve) => setTimeout(resolve, (queue.visibilityTimeoutSeconds + 1) * 1000));
    await subject.stop();

    expect(handleMessage).toHaveBeenCalledTimes(1);
  });
});

describe('DLQ', () => {
  it('parks a permanently failing message after maxReceiveCount attempts', async () => {
    handleMessage.mockRejectedValue(new Error('this payload will never be handleable'));

    await queue.send(message);
    const subject = consumer();
    subject.start();

    // The point of the DLQ is that this stops: a poison message must not be retried
    // forever, occupying a receive slot and filling the logs.
    const dlq: unknown[] = [];
    await eventually(async () => {
      dlq.push(...(await queue.drainDlq()));
      return dlq.length > 0;
    }, 50_000);

    await subject.stop();

    expect(dlq).toHaveLength(1);
    expect(dlq[0]).toMatchObject({ eventId: 1, type: 'record_event' });
    // Attempted exactly as many times as the redrive policy allows, then handed over.
    expect(handleMessage).toHaveBeenCalledTimes(queue.maxReceiveCount);
  });
});

describe('poison messages', () => {
  it('discards an unparseable body instead of letting it occupy the queue', async () => {
    handleMessage.mockResolvedValue(undefined);

    await queue.sendRaw('{ this will never be JSON');
    const subject = consumer();
    subject.start();

    // A body that cannot parse never becomes parseable, so redelivering it would only
    // burn attempts until it dead-lettered. It is dropped on the first look.
    await eventually(async () => (await queue.approximateVisible()) === 0);
    await new Promise((resolve) => setTimeout(resolve, (queue.visibilityTimeoutSeconds + 1) * 1000));
    await subject.stop();

    expect(handleMessage).not.toHaveBeenCalled();
    expect(await queue.drainDlq()).toHaveLength(0);
  });
});

describe('worker crash and restart', () => {
  it('hands a message being processed at the moment of a crash to the next process', async () => {
    // The crashing process: it receives the message, starts work, and dies holding it.
    // `stop()` is deliberately not called — that is the graceful path, and a crash is
    // precisely the case where it does not run.
    let firstAttemptStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstAttemptStarted = resolve;
    });

    handleMessage.mockImplementationOnce(async () => {
      firstAttemptStarted();
      // Never returns — the process is gone before this work could finish.
      await new Promise(() => undefined);
    });
    handleMessage.mockResolvedValue(undefined);

    await queue.send(message);
    const crashing = consumer();
    crashing.start();
    await started;

    // A second process starts, as ECS would replace the task. The message it picks up is
    // the one the dead process never deleted.
    const replacement = consumer();
    replacement.start();

    await eventually(() => handleMessage.mock.calls.length >= 2, 50_000);
    await replacement.stop();

    expect(handleMessage.mock.calls[1]?.[1]).toMatchObject({ eventId: 1 });
    await eventually(async () => (await queue.approximateVisible()) === 0);
  });

  it('lets an in-flight message finish on a graceful stop, so it is not redelivered', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    handleMessage.mockImplementationOnce(async () => {
      await gate;
    });
    handleMessage.mockResolvedValue(undefined);

    await queue.send(message);
    const subject = consumer();
    subject.start();

    await eventually(() => handleMessage.mock.calls.length >= 1);

    // ECS sends SIGTERM and waits. `stop()` must not abandon the in-flight batch, or
    // work that had already succeeded would be redelivered and done twice.
    const stopping = subject.stop();
    release();
    await stopping;

    expect(handleMessage).toHaveBeenCalledTimes(1);
    await eventually(async () => (await queue.approximateVisible()) === 0);
  });
});

afterEach(async () => {
  // Leftovers from a failed expectation must not leak into the next test.
  await queue.drainDlq();
});
