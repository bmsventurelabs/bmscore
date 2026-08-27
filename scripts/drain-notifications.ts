/**
 * Local CLI: consume the notifications queue with the real sender and a stub provider.
 *
 *   pnpm email:drain [--once]
 *
 * The deployed consumer is a Lambda, and there is no Lambda locally. Emulating one would
 * test the emulator; instead this runs **the same `EmailSender`** the Lambda runs, over
 * the same ElasticMQ queue the API publishes to, with the provider stubbed. That covers
 * every part of the path except the outbound HTTPS call — template resolution from
 * DynamoDB Local, rendering, deduplication against the send log, and the log write.
 *
 * It is the roadmap's "verifies locally against ElasticMQ with a stubbed sender", and it
 * is the only way to see the queue actually carry a message before deploying.
 *
 * Deliberately *not* wired into `pnpm dev:up`: a background process that silently eats
 * the queue makes "why is nothing on the queue?" a confusing question. Run it when you
 * want to watch delivery happen.
 */
import { DeleteMessageCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { createSqsClient } from '@bmscore/events';
import {
  EmailLogRepository,
  EmailMessageSchema,
  EmailSender,
  EmailTemplatesRepository,
  createEmailDocumentClient,
  localEmailProvider,
  resolveEmailTableNames,
  type EmailProvider,
  type OutboundEmail,
} from '@bmscore/notifications';
import { createLogger, optionalEnv } from '@bmscore/shared';

const logger = createLogger({ service: 'drain-notifications' });

const QUEUE_URL = optionalEnv(
  'NOTIFICATIONS_QUEUE_URL',
  `http://127.0.0.1:9324/000000000000/bmscore-${optionalEnv('BMSCORE_STAGE', 'dev')}-notifications`,
);

async function main(): Promise<void> {
  const once = process.argv.includes('--once');

  // `localEmailProvider` refuses to run without this, which is the guard that keeps a
  // real key from ever being picked up by something that is not local development.
  process.env.BMSCORE_RUNTIME_MODE ??= 'local';
  process.env.DYNAMODB_ENDPOINT ??= 'http://127.0.0.1:8000';
  process.env.SQS_ENDPOINT ??= 'http://127.0.0.1:9324';
  process.env.AWS_ACCESS_KEY_ID ??= 'local';
  process.env.AWS_SECRET_ACCESS_KEY ??= 'local';

  const sqs = createSqsClient();
  const client = createEmailDocumentClient();
  const tables = resolveEmailTableNames();
  // The stub unless RESEND_API_KEY and EMAIL_FROM_ADDRESS are both set — in which case
  // this really does send, which is the whole point of being able to run it that way.
  const provider = localEmailProvider({ logger });
  const rendered: OutboundEmail[] = [];

  const sender = new EmailSender({
    templates: new EmailTemplatesRepository(client, tables.emailTemplates, logger),
    log: new EmailLogRepository(client, tables.emailLog, logger),
    provider,
    from: optionalEnv('EMAIL_FROM_ADDRESS', 'bmscore <no-reply@bmscore.invalid>'),
    logger,
  });

  logger.info('draining the notifications queue', { queue_url: QUEUE_URL, once });

  let running = true;
  process.on('SIGINT', () => {
    running = false;
  });

  while (running) {
    const received = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: QUEUE_URL,
        MaxNumberOfMessages: 10,
        // Long polling, exactly as the Lambda event source does — a busy loop against a
        // local queue burns a core for nothing.
        WaitTimeSeconds: once ? 1 : 10,
        AttributeNames: ['ApproximateReceiveCount'],
      }),
    );

    const messages = received.Messages ?? [];
    for (const raw of messages) {
      try {
        const message = EmailMessageSchema.parse(JSON.parse(raw.Body ?? '{}'));
        const attempt = Number(raw.Attributes?.ApproximateReceiveCount) || 1;
        await sender.send(message, attempt);

        // Deleted only on success, so a retryable failure behaves the way it does in
        // production: the message reappears after the visibility timeout.
        await sqs.send(
          new DeleteMessageCommand({ QueueUrl: QUEUE_URL, ReceiptHandle: raw.ReceiptHandle }),
        );
      } catch (error) {
        logger.warn('message failed; leaving it on the queue', { error });
      }
    }

    // Printed whichever provider is in use: seeing the wording is useful even when the
    // message really went out.
    for (const email of drainRendered(provider, rendered)) {
      console.log(`\n─── to ${email.to} ───\n${email.subject}\n\n${email.text}\n`);
    }

    if (once) break;
  }
}

/**
 * What the stub collected, or nothing.
 *
 * `ResendEmailProvider` keeps no record — it is the deployed class and has no business
 * accumulating copies of every message in memory — so with a real key there is nothing
 * to print here and the send log is where the evidence lives.
 */
function drainRendered(provider: EmailProvider, fallback: OutboundEmail[]): OutboundEmail[] {
  return 'drain' in provider && typeof provider.drain === 'function'
    ? (provider.drain as () => OutboundEmail[])()
    : fallback;
}

main().catch((error: unknown) => {
  logger.error('draining failed', { error });
  process.exit(1);
});
