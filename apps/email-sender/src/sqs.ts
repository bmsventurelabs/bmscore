/**
 * The notifications queue consumer.
 *
 * ## Partial batch failure, and why it is not optional
 *
 * The event source is configured with `reportBatchItemFailures`, so this returns the
 * ids of the messages that failed rather than throwing. Without it, one undeliverable
 * message in a batch of ten redelivers **all ten** — nine people get the same email
 * five times before the bad one reaches the DLQ. The send log's deduplication would
 * catch that, but relying on it to paper over a batching mistake is the wrong order.
 *
 * ## What counts as a failure
 *
 * Only what `EmailSender.send` chooses to throw, which is only what is worth retrying —
 * a 5xx, a rate limit, a network error. A malformed address or an unrenderable template
 * is recorded as `failed` and *not* reported, because five more attempts produce five
 * more identical failures and a DLQ message that says nothing the log did not.
 *
 * A message that will not even parse is dropped with a log line rather than retried. It
 * cannot become valid, and nothing that can write to this queue should be producing one.
 */
import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { EmailMessageSchema } from '@bmscore/notifications';
import { getContext } from './context.js';

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const context = await getContext();
  const batchItemFailures: { itemIdentifier: string }[] = [];

  for (const record of event.Records) {
    try {
      await handleRecord(record);
    } catch (error) {
      context.logger.warn('email message failed; returning it to the queue', {
        message_id: record.messageId,
        error,
      });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
}

async function handleRecord(record: SQSRecord): Promise<void> {
  const context = await getContext();

  let message;
  try {
    message = EmailMessageSchema.parse(JSON.parse(record.body));
  } catch (error) {
    // Deliberately swallowed. A body that does not parse will not parse on the fifth
    // attempt either, and reporting it as a batch item failure only delays the same
    // outcome by five redeliveries.
    context.logger.error('unparseable email message; dropping it', {
      sqs_message_id: record.messageId,
      error,
    });
    return;
  }

  // SQS's own count, so this measures genuine redeliveries rather than in-process
  // retries — which is what makes the send log's `attempts` worth reading.
  const attempt = Number(record.attributes.ApproximateReceiveCount) || 1;

  await context.sender.send(message, attempt);
}
