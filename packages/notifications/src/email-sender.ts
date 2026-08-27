/**
 * Resolve the template, render it, hand it to the provider, write the log.
 *
 * The whole of what "sending an email" means, in one place, so that the three things
 * that call it — the SQS consumer, the Cognito custom-sender trigger, and local
 * development's in-process publisher — differ only in how the message reached them.
 *
 * ## Why resolution happens here and not at publish time
 *
 * This is the stage's "done when": *a template edited in the control plane changes the
 * next email sent*. Reading the row at delivery means an edit takes effect immediately,
 * including for a message already sitting on the queue. Rendering at publish would have
 * frozen the wording at enqueue and made the sentence false.
 */
import { newId, type Logger } from '@bmscore/shared';
import { getEmailTemplateDefinition } from './definitions/index.js';
import type { EmailLogRepository } from './email-log.repository.js';
import { emailLogExpiry } from './email-log.repository.js';
import type { EmailTemplatesRepository } from './email-templates.repository.js';
import { renderTemplate } from './render.js';
import { EmailSendError, type EmailProvider } from './resend-client.js';
import type { EmailMessage, EmailSendRecord, EmailTemplateKey } from './types.js';

export interface EmailSenderOptions {
  templates: EmailTemplatesRepository;
  log: EmailLogRepository;
  provider: EmailProvider;
  /** The verified sending identity, e.g. `bmscore <no-reply@example.com>`. */
  from: string;
  replyTo?: string;
  logger?: Logger;
}

export class EmailSender {
  constructor(private readonly options: EmailSenderOptions) {}

  /**
   * Sends one queued message.
   *
   * Throws only when SQS should try again. That is the single decision this method
   * makes, and every branch below is about getting it right:
   *
   *   - **Already sent** → return. The send log is the deduplication, which a standard
   *     queue needs because it guarantees at-least-once and nothing more.
   *   - **Provider says "later"** (5xx, 429, network) → throw, so the message becomes
   *     visible again and the DLQ catches it after five attempts.
   *   - **Provider says "never"** (422, a malformed address) → record `failed` and
   *     return. Retrying a permanently invalid message four more times costs four more
   *     provider calls and reaches the DLQ with the same answer.
   *   - **We could not render it** → record `failed` and return, for the same reason: a
   *     missing variable will still be missing on the fifth attempt.
   */
  async send(message: EmailMessage, attempt = 1): Promise<void> {
    const existing = await this.options.log.get(message.message_id).catch(() => undefined);
    if (existing?.status === 'sent') {
      this.options.logger?.info('email already sent; skipping redelivery', {
        message_id: message.message_id,
      });
      return;
    }

    const now = new Date();
    const base = {
      message_id: message.message_id,
      template_key: message.template_key,
      to: message.to,
      ...(message.organisation_id ? { organisation_id: message.organisation_id } : {}),
      attempts: attempt,
      created_at: existing?.created_at ?? now.toISOString(),
      updated_at: now.toISOString(),
      expires_at: emailLogExpiry(now),
    };

    let rendered;
    try {
      const template = await this.options.templates.resolve(message.template_key);
      const definition = getEmailTemplateDefinition(message.template_key);
      rendered = renderTemplate(template, definition, message.variables);
    } catch (error) {
      // Deterministic: the same message will fail identically every time.
      await this.record({ ...base, status: 'failed', error: describe(error) });
      this.options.logger?.error('could not render the email; not retrying', {
        message_id: message.message_id,
        template_key: message.template_key,
        error,
      });
      return;
    }

    try {
      const { providerMessageId } = await this.options.provider.send({
        from: this.options.from,
        to: message.to,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        ...(this.options.replyTo ? { replyTo: this.options.replyTo } : {}),
      });

      await this.record({ ...base, status: 'sent', provider_message_id: providerMessageId });

      this.options.logger?.info('email sent', {
        message_id: message.message_id,
        template_key: message.template_key,
        provider_message_id: providerMessageId,
        // Worth measuring: this is the number that says whether "asynchronous only" is
        // costing anybody anything noticeable.
        queued_ms: now.getTime() - new Date(message.queued_at).getTime(),
      });
    } catch (error) {
      const retryable = error instanceof EmailSendError && error.retryable;
      await this.record({ ...base, status: 'failed', error: describe(error) });

      if (retryable) {
        this.options.logger?.warn('email send failed; letting the queue retry', {
          message_id: message.message_id,
          attempt,
          error,
        });
        throw error;
      }

      this.options.logger?.error('email send failed permanently; not retrying', {
        message_id: message.message_id,
        error,
      });
    }
  }

  /**
   * Renders and sends without a queue, for a caller that already has the variables and
   * cannot enqueue.
   *
   * The Cognito `CustomEmailSender` trigger is the only such caller, and its constraint
   * is specific: it holds a **decrypted one-time code**. Putting that on a queue would
   * widen the code's exposure from one function's memory to a queue with a four-day
   * retention, for no gain — the trigger is already outside the VPC and can reach the
   * provider itself.
   *
   * Still writes the send log, so a missing verification email is as diagnosable as a
   * missing invitation.
   */
  async sendNow(input: {
    templateKey: EmailTemplateKey;
    to: string;
    variables: Record<string, string>;
  }): Promise<void> {
    await this.send({
      message_id: newId(),
      template_key: input.templateKey,
      to: input.to,
      variables: input.variables,
      queued_at: new Date().toISOString(),
    });
  }

  private async record(record: EmailSendRecord): Promise<void> {
    await this.options.log.record(record);
  }
}

/** Never let a provider's error body become the whole log row. */
function describe(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2000);
}
