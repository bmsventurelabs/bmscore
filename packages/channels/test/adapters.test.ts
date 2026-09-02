/**
 * The three adapters, against the interface.
 *
 * The signature tests are the point of this file. A webhook endpoint is unauthenticated
 * and publicly reachable, so `verify` is the only thing between a stranger and the
 * ability to speak to a business's agent as one of its customers — and a `verify` that
 * returns `true` too easily fails silently and permanently.
 *
 * The parse tests exist for a narrower reason, learned from the envelopes themselves:
 * every one of these providers sends things down the same webhook that are *not* customer
 * messages — read receipts, bot echoes, edits — and each one, treated as a message, starts
 * a real agent run that spends the tenant's tokens.
 */
import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  SlackAdapter,
  TelegramAdapter,
  WhatsAppAdapter,
  buildChannelRegistry,
  resolveAllowedChannels,
} from '../src/index.js';

const SECRET = 'app-secret-value';

function whatsappBody(messages: unknown[], phoneNumberId = 'pn-1'): string {
  return JSON.stringify({
    entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, messages } }] }],
  });
}

describe('WhatsApp', () => {
  const adapter = new WhatsAppAdapter();

  describe('verify', () => {
    const raw = Buffer.from(whatsappBody([]));
    const signature = `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`;

    it('accepts a correct signature over the raw body', () => {
      expect(adapter.verify(raw, { 'x-hub-signature-256': signature }, SECRET)).toBe(true);
    });

    /**
     * The reason ingress captures the raw body before any JSON parse. Re-serialising
     * produces semantically identical JSON with different bytes, and therefore a
     * different HMAC — this asserts the failure so nobody "simplifies" that away.
     */
    it('rejects a re-serialised body that is semantically identical', () => {
      const reserialised = Buffer.from(JSON.stringify(JSON.parse(raw.toString())) + ' ');
      expect(adapter.verify(reserialised, { 'x-hub-signature-256': signature }, SECRET)).toBe(
        false,
      );
    });

    it.each([
      ['a wrong secret', { 'x-hub-signature-256': signature }, 'other-secret'],
      ['no header', {}, SECRET],
      ['no secret configured', { 'x-hub-signature-256': signature }, ''],
      ['a truncated signature', { 'x-hub-signature-256': 'sha256=abc' }, SECRET],
      ['the wrong algorithm', { 'x-hub-signature-256': `sha1=${'0'.repeat(40)}` }, SECRET],
      ['a bare hex string with no algorithm', { 'x-hub-signature-256': 'deadbeef' }, SECRET],
    ])('rejects %s', (_label, headers, secret) => {
      expect(adapter.verify(raw, headers, secret)).toBe(false);
    });
  });

  describe('handshake', () => {
    it('echoes hub.challenge as text/plain', () => {
      const response = adapter.handshake({
        method: 'GET',
        query: { 'hub.mode': 'subscribe', 'hub.challenge': '12345' },
        body: null,
      });
      // JSON here fails Meta's subscription with no useful error.
      expect(response).toEqual({ status: 200, contentType: 'text/plain', body: '12345' });
    });

    it('is null for a real message POST', () => {
      expect(adapter.handshake({ method: 'POST', query: {}, body: {} })).toBeNull();
    });
  });

  describe('routeKey', () => {
    /** OUR number, never the sender's. See the interface header. */
    it('is the phone_number_id, not the sender', () => {
      const body = JSON.parse(
        whatsappBody([{ id: 'm1', from: '27820001111', text: { body: 'hi' } }]),
      );
      expect(adapter.routeKey(body)).toBe('pn-1');
    });

    it('is null for an envelope it does not recognise', () => {
      expect(adapter.routeKey({ nonsense: true })).toBeNull();
    });
  });

  describe('parse', () => {
    it('returns every message in one POST', () => {
      const body = JSON.parse(
        whatsappBody([
          { id: 'm1', from: '27820001111', timestamp: '1700000000', text: { body: 'first' } },
          { id: 'm2', from: '27820001111', timestamp: '1700000001', text: { body: 'second' } },
        ]),
      );
      expect(adapter.parse(body).map((m) => m.text)).toEqual(['first', 'second']);
      expect(adapter.parse(body)[0]).toMatchObject({
        providerMessageId: 'm1',
        from: '27820001111',
        sentAt: 1_700_000_000_000,
      });
    });

    /**
     * Meta sends delivery and read receipts down the same webhook, with no `messages`
     * array. Each one treated as a message is a full agent run on the tenant's budget.
     */
    it('ignores a status callback carrying no messages', () => {
      const body = {
        entry: [
          {
            changes: [
              { value: { metadata: { phone_number_id: 'pn-1' }, statuses: [{ status: 'read' }] } },
            ],
          },
        ],
      };
      expect(adapter.parse(body)).toEqual([]);
    });

    it('ignores a non-text message rather than inventing empty text', () => {
      const body = JSON.parse(whatsappBody([{ id: 'm1', from: '278', type: 'image' }]));
      expect(adapter.parse(body)).toEqual([]);
    });

    it('survives an envelope shape it has never seen', () => {
      expect(adapter.parse({ entry: 'not an array' })).toEqual([]);
      expect(adapter.parse(null)).toEqual([]);
    });
  });
});

describe('Slack', () => {
  const adapter = new SlackAdapter();
  const raw = Buffer.from(JSON.stringify({ team_id: 'T1', api_app_id: 'A1' }));

  function sign(timestamp: number): string {
    return `v0=${createHmac('sha256', SECRET).update(`v0:${timestamp}:${raw.toString()}`).digest('hex')}`;
  }

  describe('verify', () => {
    it('accepts a fresh, correctly signed request', () => {
      const ts = Math.floor(Date.now() / 1000);
      expect(
        adapter.verify(
          raw,
          { 'x-slack-signature': sign(ts), 'x-slack-request-timestamp': String(ts) },
          SECRET,
        ),
      ).toBe(true);
    });

    /**
     * Slack, unlike Meta, signs a timestamp — so the replay window is a real check here.
     * A correctly signed request captured an hour ago must not work.
     */
    it('rejects a correctly signed request from outside the replay window', () => {
      const stale = Math.floor(Date.now() / 1000) - 3600;
      expect(
        adapter.verify(
          raw,
          { 'x-slack-signature': sign(stale), 'x-slack-request-timestamp': String(stale) },
          SECRET,
        ),
      ).toBe(false);
    });

    it('rejects a timestamp far in the future as readily as one in the past', () => {
      const ahead = Math.floor(Date.now() / 1000) + 3600;
      expect(
        adapter.verify(
          raw,
          { 'x-slack-signature': sign(ahead), 'x-slack-request-timestamp': String(ahead) },
          SECRET,
        ),
      ).toBe(false);
    });
  });

  it('answers url_verification over POST, where Meta uses a GET', () => {
    const response = adapter.handshake({
      method: 'POST',
      query: {},
      body: { type: 'url_verification', challenge: 'abc' },
    });
    expect(response?.contentType).toBe('application/json');
    expect(JSON.parse(response?.body ?? '{}')).toEqual({ challenge: 'abc' });
  });

  it('routes on team plus app, since neither identifies us alone', () => {
    expect(adapter.routeKey({ team_id: 'T1', api_app_id: 'A1' })).toBe('T1:A1');
    expect(adapter.routeKey({ team_id: 'T1' })).toBeNull();
  });

  describe('parse', () => {
    it('reads a plain message and carries thread_ts through', () => {
      const parsed = adapter.parse({
        event: {
          type: 'message',
          user: 'U1',
          text: 'hello',
          ts: '1700000000.000100',
          thread_ts: '1699999999.000100',
        },
      });
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({
        from: 'U1',
        text: 'hello',
        providerThreadId: '1699999999.000100',
      });
    });

    /**
     * Our own reply comes back as an event. Without this the agent answers itself, and
     * each answer is another event — Slack's version of a mail loop, on the tenant's bill.
     */
    it('ignores a message from a bot', () => {
      expect(
        adapter.parse({
          event: { type: 'message', bot_id: 'B1', user: 'U1', text: 'echo', ts: '1.0' },
        }),
      ).toEqual([]);
    });

    it('ignores edits, deletions and joins', () => {
      expect(
        adapter.parse({
          event: { type: 'message', subtype: 'message_changed', user: 'U1', text: 'x', ts: '1.0' },
        }),
      ).toEqual([]);
    });
  });
});

describe('Telegram', () => {
  const adapter = new TelegramAdapter();

  it('compares its secret token in constant time', () => {
    expect(
      adapter.verify(Buffer.alloc(0), { 'x-telegram-bot-api-secret-token': SECRET }, SECRET),
    ).toBe(true);
    expect(
      adapter.verify(Buffer.alloc(0), { 'x-telegram-bot-api-secret-token': 'nope' }, SECRET),
    ).toBe(false);
    expect(adapter.verify(Buffer.alloc(0), {}, SECRET)).toBe(false);
    // An unconfigured secret must never make everything valid.
    expect(adapter.verify(Buffer.alloc(0), { 'x-telegram-bot-api-secret-token': '' }, '')).toBe(
      false,
    );
  });

  /** No exchange to perform, and the interface did not need an escape hatch to say so. */
  it('has no handshake', () => {
    expect(adapter.handshake({ method: 'GET', query: {}, body: null })).toBeNull();
  });

  it('routes on the chat, not the sender', () => {
    const update = { message: { message_id: 5, chat: { id: -100 }, from: { id: 42 }, text: 'hi' } };
    expect(adapter.routeKey(update)).toBe('-100');
    expect(adapter.parse(update)[0]?.from).toBe('42');
  });

  it('ignores another bot in a group chat', () => {
    expect(
      adapter.parse({
        message: { message_id: 5, chat: { id: 1 }, from: { id: 9, is_bot: true }, text: 'x' },
      }),
    ).toEqual([]);
  });
});

describe('the allowlist', () => {
  const registry = buildChannelRegistry();

  it('offers nothing when unset — a public writer is opt-in per stage', () => {
    expect(resolveAllowedChannels(registry, {})).toEqual([]);
  });

  it('allows the shipped provider', () => {
    expect(
      resolveAllowedChannels(registry, { CHANNEL_ALLOWLIST: 'whatsapp' }).map(
        (a) => a.descriptor.key,
      ),
    ).toEqual(['whatsapp']);
  });

  /**
   * The rule that stops "it compiled, so we turned it on". Slack and Telegram are written
   * and tested but have never been proven against a real account, and a signature check
   * cannot be proven against a stub.
   */
  it.each(['slack', 'telegram'])('refuses to enable the unshipped %s adapter', (provider) => {
    expect(() => resolveAllowedChannels(registry, { CHANNEL_ALLOWLIST: provider })).toThrow(
      /adapter stub rather than a shipped provider/,
    );
  });

  it('refuses an unknown provider at boot', () => {
    expect(() => resolveAllowedChannels(registry, { CHANNEL_ALLOWLIST: 'signal' })).toThrow(
      /not in the catalogue/,
    );
  });
});
