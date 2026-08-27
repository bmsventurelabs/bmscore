/**
 * Table `email-log`: PK `message_id`. GSI `by-provider-id`: PK `provider_message_id`.
 *
 * The answer to "did that invite actually go out, and what happened to it".
 *
 * The index exists for one caller: the bounce webhook. A provider tells us its own id
 * and knows nothing of ours, so without the index the only way to act on a bounce would
 * be a scan of every message ever sent.
 *
 * Rows expire — see `expires_at` on `EmailSendRecordSchema` for why a send log is
 * deliberately not a permanent record of every address the platform has mailed.
 */
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import type { Logger } from '@bmscore/shared';
import {
  EmailSendRecordSchema,
  type EmailSendRecord,
  type EmailSendStatus,
} from './types.js';

export const EMAIL_LOG_BY_PROVIDER_ID_INDEX = 'by-provider-id';

/** Long enough to investigate a delivery complaint, short enough not to be an archive. */
export const EMAIL_LOG_RETENTION_DAYS = 30;

export function emailLogExpiry(now: Date, retentionDays = EMAIL_LOG_RETENTION_DAYS): number {
  // Epoch **seconds** — DynamoDB's TTL silently ignores a value in milliseconds, which
  // reads as "TTL is not working" months later rather than as a unit error.
  return Math.floor(now.getTime() / 1000) + retentionDays * 24 * 60 * 60;
}

export class EmailLogRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly logger?: Logger,
  ) {}

  async get(messageId: string): Promise<EmailSendRecord | undefined> {
    const result = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { message_id: messageId } }),
    );
    return result.Item ? EmailSendRecordSchema.parse(result.Item) : undefined;
  }

  async put(record: EmailSendRecord): Promise<EmailSendRecord> {
    const parsed = EmailSendRecordSchema.parse(record);
    await this.client.send(new PutCommand({ TableName: this.tableName, Item: parsed }));
    return parsed;
  }

  /**
   * Records an outcome without ever failing the send.
   *
   * The log is a diagnostic, and a diagnostic that can fail the thing it observes is
   * worse than no diagnostic: an email successfully handed to the provider would be
   * redelivered by SQS because writing the row afterwards threw, and the recipient would
   * get it twice. So every error here is swallowed and logged.
   */
  async record(record: EmailSendRecord): Promise<void> {
    try {
      await this.put(record);
    } catch (error) {
      this.logger?.error('could not write the email send log', {
        message_id: record.message_id,
        status: record.status,
        error,
      });
    }
  }

  /** The row a provider's own message id belongs to, for a bounce or complaint. */
  async findByProviderId(providerMessageId: string): Promise<EmailSendRecord | undefined> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: EMAIL_LOG_BY_PROVIDER_ID_INDEX,
        KeyConditionExpression: '#provider_message_id = :provider_message_id',
        ExpressionAttributeNames: { '#provider_message_id': 'provider_message_id' },
        ExpressionAttributeValues: { ':provider_message_id': providerMessageId },
        Limit: 1,
      }),
    );
    const item = result.Items?.[0];
    return item ? EmailSendRecordSchema.parse(item) : undefined;
  }

  /**
   * Moves a row to `bounced` or `complained`.
   *
   * Conditional on the row existing, so a webhook for a message this deployment never
   * sent — a replay, or another stage sharing a provider account — writes nothing rather
   * than creating a row with no send in it. DynamoDB's UpdateItem upserts by default,
   * and that default is exactly the shape `tenant-registry` was bitten by.
   */
  async markDelivery(
    providerMessageId: string,
    status: Extract<EmailSendStatus, 'bounced' | 'complained'>,
    error: string | undefined,
    now: string,
  ): Promise<EmailSendRecord | undefined> {
    const existing = await this.findByProviderId(providerMessageId);
    if (!existing) {
      this.logger?.warn('delivery event for an unknown message', {
        provider_message_id: providerMessageId,
        status,
      });
      return undefined;
    }

    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { message_id: existing.message_id },
        ConditionExpression: 'attribute_exists(message_id)',
        UpdateExpression: error
          ? 'SET #status = :status, updated_at = :now, #error = :error'
          : 'SET #status = :status, updated_at = :now',
        ExpressionAttributeNames: {
          '#status': 'status',
          ...(error ? { '#error': 'error' } : {}),
        },
        ExpressionAttributeValues: {
          ':status': status,
          ':now': now,
          ...(error ? { ':error': error.slice(0, 2000) } : {}),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );

    return EmailSendRecordSchema.parse(result.Attributes);
  }
}
