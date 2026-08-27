/**
 * Everything the three handlers share, built once per Lambda container.
 *
 * Module-scope caching is the point: a warm container reuses the DynamoDB client, the
 * parsed configuration and — the expensive one — the Secrets Manager lookup. Fetching
 * that per invocation would add a round trip to every email and bill for a secret read
 * per message.
 */
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  EmailLogRepository,
  EmailSender,
  EmailTemplatesRepository,
  ResendEmailProvider,
  StubEmailProvider,
  createEmailDocumentClient,
  resolveEmailTableNames,
  type EmailProvider,
} from '@bmscore/notifications';
import { createLogger, optionalEnv, requireEnv, type Logger } from '@bmscore/shared';

export interface SenderContext {
  sender: EmailSender;
  log: EmailLogRepository;
  templates: EmailTemplatesRepository;
  logger: Logger;
  /** Verifies the delivery webhook. Absent when the secret carries no webhook key. */
  webhookSecret?: string;
  /** Where a template's `{{app_url}}` points. */
  appUrl: string;
}

/**
 * Both provider credentials, in one Secrets Manager entry.
 *
 * One secret rather than two because they are rotated together and read together — and
 * because the webhook key must not be an environment variable. A Lambda's environment is
 * visible to anyone with `lambda:GetFunctionConfiguration`, which is a much wider set of
 * principals than `secretsmanager:GetSecretValue` on one ARN.
 */
interface EmailSecret {
  /** Resend API key. Starts `re_`. */
  apiKey?: string;
  /** Svix-format webhook signing secret. Starts `whsec_`. */
  webhookSecret?: string;
}

let cached: Promise<SenderContext> | undefined;

export function getContext(): Promise<SenderContext> {
  cached ??= build();
  return cached;
}

/**
 * Reads the secret, or returns nothing.
 *
 * Returning empty rather than throwing is deliberate. A stage that has been deployed but
 * whose provider credentials nobody has filled in yet is a **normal state** — the
 * infrastructure comes up before the account does — and a sender that crash-loops in
 * that state is far harder to diagnose than one that logs every email it would have
 * sent. The stub provider takes over, and the send log records what happened.
 */
async function readSecret(logger: Logger): Promise<EmailSecret> {
  const secretArn = process.env.EMAIL_PROVIDER_SECRET_ARN;
  if (!secretArn) {
    logger.warn('no EMAIL_PROVIDER_SECRET_ARN; email will be logged, not sent');
    return {};
  }

  let parsed: EmailSecret;
  try {
    const client = new SecretsManagerClient({
      region: optionalEnv('AWS_REGION', 'af-south-1'),
    });
    const result = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
    parsed = JSON.parse(result.SecretString ?? '{}') as EmailSecret;
  } catch (error) {
    logger.error('could not read the provider secret; email will be logged, not sent', {
      error,
    });
    return {};
  }

  // The secret is created by CDK holding placeholders, so "present" and "usable" are
  // different states. Every Resend key starts `re_` and every Svix secret `whsec_`,
  // which distinguishes the two without ever logging a value.
  const apiKey = parsed.apiKey?.startsWith('re_') ? parsed.apiKey : undefined;
  const webhookSecret = parsed.webhookSecret?.startsWith('whsec_')
    ? parsed.webhookSecret
    : undefined;

  if (!apiKey) logger.warn('the provider secret holds no usable API key; email will be logged');
  if (!webhookSecret) logger.warn('the provider secret holds no webhook key; bounces are off');

  return { ...(apiKey ? { apiKey } : {}), ...(webhookSecret ? { webhookSecret } : {}) };
}

async function build(): Promise<SenderContext> {
  const logger = createLogger({ service: 'email-sender' });
  const tables = resolveEmailTableNames();
  const client = createEmailDocumentClient();

  const templates = new EmailTemplatesRepository(client, tables.emailTemplates, logger);
  const log = new EmailLogRepository(client, tables.emailLog, logger);

  const secret = await readSecret(logger);
  const provider: EmailProvider = secret.apiKey
    ? new ResendEmailProvider({ apiKey: secret.apiKey, logger })
    : new StubEmailProvider(logger);

  const sender = new EmailSender({
    templates,
    log,
    provider,
    // Required rather than defaulted: an unverified sending domain means every message
    // is refused, and a placeholder default would turn that into a runtime mystery
    // rather than a deployment-time error.
    from: requireEnv('EMAIL_FROM_ADDRESS'),
    ...(process.env.EMAIL_REPLY_TO ? { replyTo: process.env.EMAIL_REPLY_TO } : {}),
    logger,
  });

  return {
    sender,
    log,
    templates,
    logger,
    ...(secret.webhookSecret ? { webhookSecret: secret.webhookSecret } : {}),
    appUrl: optionalEnv('APP_URL', 'https://localhost'),
  };
}
