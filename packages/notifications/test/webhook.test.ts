/**
 * The webhook's signature check.
 *
 * This endpoint is unauthenticated and publicly reachable — that is what a webhook is —
 * so the signature is the only thing between a stranger and the ability to mark any
 * message bounced. Every branch below is a way that check could be wrong in a way no
 * successful delivery would reveal.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseDeliveryEvent, verifyWebhookSignature } from '../src/webhook.js';

const SECRET = `whsec_${Buffer.from('a-signing-key-of-some-length').toString('base64')}`;
const NOW = new Date('2026-08-27T12:00:00.000Z');

function sign(body: string, id = 'msg_1', at = Math.floor(NOW.getTime() / 1000)): {
  id: string;
  timestamp: string;
  signature: string;
} {
  const key = Buffer.from(SECRET.replace(/^whsec_/, ''), 'base64');
  const digest = createHmac('sha256', key).update(`${id}.${String(at)}.${body}`).digest('base64');
  return { id, timestamp: String(at), signature: `v1,${digest}` };
}

describe('verifyWebhookSignature', () => {
  const body = JSON.stringify({ type: 'email.bounced', data: { email_id: 'p_1' } });

  it('accepts a correctly signed request', () => {
    expect(verifyWebhookSignature(SECRET, sign(body), body, NOW)).toEqual({ ok: true });
  });

  it('rejects a body that was altered after signing', () => {
    const headers = sign(body);
    const tampered = JSON.stringify({ type: 'email.bounced', data: { email_id: 'p_2' } });

    expect(verifyWebhookSignature(SECRET, headers, tampered, NOW).ok).toBe(false);
  });

  it('rejects a signature made with a different secret', () => {
    const other = `whsec_${Buffer.from('a-completely-different-key').toString('base64')}`;
    expect(verifyWebhookSignature(other, sign(body), body, NOW).ok).toBe(false);
  });

  it('rejects a replay from outside the tolerance window', () => {
    // A signature alone is replayable forever. This is the check that stops a request
    // captured last month from being resent to mark a fresh message bounced.
    const old = Math.floor(NOW.getTime() / 1000) - 60 * 60;
    const result = verifyWebhookSignature(SECRET, sign(body, 'msg_1', old), body, NOW);

    expect(result).toEqual({ ok: false, reason: 'timestamp outside tolerance' });
  });

  it('rejects a future timestamp as well as an old one', () => {
    const ahead = Math.floor(NOW.getTime() / 1000) + 60 * 60;
    expect(verifyWebhookSignature(SECRET, sign(body, 'msg_1', ahead), body, NOW).ok).toBe(false);
  });

  it('rejects a request with no signature headers at all', () => {
    expect(verifyWebhookSignature(SECRET, {}, body, NOW)).toEqual({
      ok: false,
      reason: 'missing svix headers',
    });
  });

  it('accepts when any one of several signatures matches', () => {
    // A secret being rotated is signed with both keys. Rejecting the list because its
    // first entry is the one we do not hold would break exactly the rotation the list
    // exists to support.
    const valid = sign(body);
    const headers = { ...valid, signature: `v1,not-the-right-one ${valid.signature}` };

    expect(verifyWebhookSignature(SECRET, headers, body, NOW)).toEqual({ ok: true });
  });

  it('does not throw on a signature of the wrong length', () => {
    // `timingSafeEqual` throws on a length mismatch, which would turn a malformed
    // request into a 500 and leak length through the difference in response.
    const valid = sign(body);
    const headers = { ...valid, signature: 'v1,c2hvcnQ=' };

    expect(verifyWebhookSignature(SECRET, headers, body, NOW).ok).toBe(false);
  });
});

describe('parseDeliveryEvent', () => {
  it('reads a bounce, with its reason', () => {
    const event = parseDeliveryEvent(
      JSON.stringify({
        type: 'email.bounced',
        data: { email_id: 'p_1', bounce: { message: 'mailbox full' } },
      }),
    );

    expect(event).toEqual({ status: 'bounced', providerMessageId: 'p_1', reason: 'mailbox full' });
  });

  it('reads a complaint', () => {
    const event = parseDeliveryEvent(
      JSON.stringify({ type: 'email.complained', data: { email_id: 'p_2' } }),
    );

    expect(event?.status).toBe('complained');
  });

  it('ignores the event types the send log does not record', () => {
    // `delivered`, `opened` and `clicked` are all real events. Open tracking in
    // particular is a product decision about surveilling recipients that nobody made.
    for (const type of ['email.delivered', 'email.opened', 'email.clicked', 'email.sent']) {
      expect(parseDeliveryEvent(JSON.stringify({ type, data: { email_id: 'p_3' } }))).toBeUndefined();
    }
  });

  it('ignores a body it cannot parse, rather than throwing', () => {
    // The handler answers 200 to everything it does not act on; a throw here would
    // become a 500, and a provider that gets 500s eventually disables the endpoint.
    expect(parseDeliveryEvent('not json')).toBeUndefined();
    expect(parseDeliveryEvent(JSON.stringify({ type: 'email.bounced' }))).toBeUndefined();
  });
});
