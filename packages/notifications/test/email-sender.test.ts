/**
 * The sender's one real decision: whether to let SQS try again.
 *
 * Everything else here is plumbing that a passing send exercises anyway. This is not —
 * it is invisible when it works and expensive in both directions when it does not. Too
 * eager, and a malformed address is retried five times before reaching a DLQ that says
 * nothing new. Too reluctant, and a provider's brief 503 loses somebody's invitation
 * permanently.
 *
 * The deduplication test matters for the same reason and is harder to see: the
 * notifications queue is **standard**, so at-least-once delivery is a certainty rather
 * than an edge case, and the send log is the only thing standing between a redelivery
 * and a second copy in somebody's inbox.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailSender } from '../src/email-sender.js';
import { EmailSendError, StubEmailProvider, type EmailProvider } from '../src/resend-client.js';
import { toEmailTemplate, getEmailTemplateDefinition } from '../src/definitions/index.js';
import type { EmailLogRepository } from '../src/email-log.repository.js';
import type { EmailTemplatesRepository } from '../src/email-templates.repository.js';
import type { EmailMessage, EmailSendRecord } from '../src/types.js';

const NOW = '2026-08-27T00:00:00.000Z';
const MESSAGE_ID = 'a'.repeat(26);

let recorded: EmailSendRecord[];
let stored: Map<string, EmailSendRecord>;

/** Resolves to the shipped default, which is what an unseeded deployment does. */
const templates = {
  resolve: (key: string) =>
    Promise.resolve(toEmailTemplate(getEmailTemplateDefinition(key as 'user.welcome'), NOW)),
} as unknown as EmailTemplatesRepository;

const log = {
  get: (messageId: string) => Promise.resolve(stored.get(messageId)),
  record: (record: EmailSendRecord) => {
    recorded.push(record);
    stored.set(record.message_id, record);
    return Promise.resolve();
  },
} as unknown as EmailLogRepository;

function message(over: Partial<EmailMessage> = {}): EmailMessage {
  return {
    message_id: MESSAGE_ID,
    template_key: 'user.welcome',
    to: 'ayanda@example.test',
    variables: { display_name: 'Ayanda Ntuli', app_url: 'https://app.example.test' },
    queued_at: NOW,
    ...over,
  };
}

function senderWith(provider: EmailProvider): EmailSender {
  return new EmailSender({
    templates,
    log,
    provider,
    from: 'bmscore <no-reply@example.test>',
    logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
  });
}

beforeEach(() => {
  recorded = [];
  stored = new Map();
});

describe('a successful send', () => {
  it('renders from the template and records the provider id', async () => {
    const provider = new StubEmailProvider();
    await senderWith(provider).send(message());

    const [sent] = provider.sent;
    expect(sent?.to).toBe('ayanda@example.test');
    expect(sent?.subject).toBe('Welcome to bmscore');
    expect(sent?.html).toContain('Ayanda Ntuli');
    // The plain-text alternative is not optional — see the render suite for why.
    expect(sent?.text).toContain('Ayanda Ntuli');

    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ status: 'sent', provider_message_id: 'stub-1' });
  });
});

describe('what is retried', () => {
  it('throws on a 5xx, so the queue redelivers', async () => {
    const provider: EmailProvider = {
      send: () => Promise.reject(new EmailSendError('provider is down', true, 503)),
    };

    await expect(senderWith(provider).send(message())).rejects.toThrow('provider is down');
    expect(recorded[0]).toMatchObject({ status: 'failed' });
  });

  it('throws on a rate limit, which is the one 4xx meaning "later"', async () => {
    const provider: EmailProvider = {
      send: () => Promise.reject(new EmailSendError('slow down', true, 429)),
    };
    await expect(senderWith(provider).send(message())).rejects.toThrow('slow down');
  });

  it('does not throw on a permanent rejection', async () => {
    // A malformed address fails identically on the fifth attempt. Retrying costs four
    // more provider calls and reaches the DLQ with the same answer the log already has.
    const provider: EmailProvider = {
      send: () => Promise.reject(new EmailSendError('invalid recipient', false, 422)),
    };

    await expect(senderWith(provider).send(message())).resolves.toBeUndefined();
    expect(recorded[0]).toMatchObject({ status: 'failed', error: 'invalid recipient' });
  });

  it('does not throw when the template cannot be rendered', async () => {
    const provider = new StubEmailProvider();
    // `user.welcome` declares `display_name` and `app_url`; neither is supplied.
    await expect(
      senderWith(provider).send(message({ variables: {} })),
    ).resolves.toBeUndefined();

    expect(provider.sent).toHaveLength(0);
    expect(recorded[0]?.status).toBe('failed');
    expect(recorded[0]?.error).toContain('display_name');
  });
});

describe('deduplication', () => {
  it('skips a message the log already records as sent', async () => {
    const provider = new StubEmailProvider();
    const sender = senderWith(provider);

    await sender.send(message(), 1);
    // The same message again, as a standard queue's at-least-once delivery guarantees
    // will eventually produce.
    await sender.send(message(), 2);

    expect(provider.sent).toHaveLength(1);
  });

  it('does retry a message the log records as failed', async () => {
    const failing = vi
      .fn<EmailProvider['send']>()
      .mockRejectedValueOnce(new EmailSendError('transient', true, 503))
      .mockResolvedValueOnce({ providerMessageId: 'provider-1' });
    const sender = senderWith({ send: failing });

    await expect(sender.send(message(), 1)).rejects.toThrow('transient');
    await sender.send(message(), 2);

    expect(failing).toHaveBeenCalledTimes(2);
    expect(stored.get(MESSAGE_ID)).toMatchObject({
      status: 'sent',
      // Taken from SQS's own receive count, so it counts genuine redeliveries.
      attempts: 2,
    });
  });

  it('keeps the original created_at across a retry', async () => {
    const failing = vi
      .fn<EmailProvider['send']>()
      .mockRejectedValueOnce(new EmailSendError('transient', true, 503))
      .mockResolvedValueOnce({ providerMessageId: 'provider-1' });
    const sender = senderWith({ send: failing });

    await expect(sender.send(message(), 1)).rejects.toThrow();
    const firstCreatedAt = stored.get(MESSAGE_ID)?.created_at;

    await sender.send(message(), 2);

    // "When did we first try to send this" is the question the log is read for; resetting
    // it on every retry would make a message that took an hour look instantaneous.
    expect(stored.get(MESSAGE_ID)?.created_at).toBe(firstCreatedAt);
  });
});
