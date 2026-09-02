/**
 * The control that stops `apps/egress` being a way out of the platform.
 *
 * Egress accepts a reply addressed to any recipient from anything on `appSecurityGroup`.
 * Without a ticket a compromised worker could pump a tenant's data to an attacker's phone
 * number in four-kilobyte chunks. It cannot check for itself — it has no database, by
 * design — so the attestation has to travel with the message, minted by the one component
 * that verified the provider's signature.
 *
 * Every test below is a way somebody might try to widen that, and each one must fail.
 */
import { describe, expect, it } from 'vitest';
import {
  REPLY_TICKET_TTL_SECONDS,
  mintReplyTicket,
  verifyReplyTicket,
  type ReplyTarget,
} from '../src/index.js';

const KEY = 'reply-ticket-signing-key';

const TARGET: ReplyTarget = {
  organisationId: 'org_a',
  provider: 'whatsapp',
  routeKey: 'pn-1',
  to: '27820001111',
};

describe('a ticket for a real conversation', () => {
  it('authorises a reply to exactly that recipient', () => {
    expect(verifyReplyTicket(mintReplyTicket(TARGET, KEY), TARGET, KEY)).toEqual({ ok: true });
  });

  /** Matches WhatsApp's own session window, so it expires when the ability to use it does. */
  it('lasts a day', () => {
    const ticket = mintReplyTicket(TARGET, KEY);
    const almost = new Date(Date.now() + (REPLY_TICKET_TTL_SECONDS - 60) * 1000);
    expect(verifyReplyTicket(ticket, TARGET, KEY, almost).ok).toBe(true);
  });
});

describe('the recipient cannot be changed', () => {
  /**
   * The headline property. A compromised worker holds a genuine ticket for a genuine
   * customer and wants to send somewhere else — this is the attempt, and it must fail.
   */
  it('refuses a different phone number', () => {
    const ticket = mintReplyTicket(TARGET, KEY);
    const result = verifyReplyTicket(ticket, { ...TARGET, to: '27999999999' }, KEY);
    expect(result).toEqual({ ok: false, reason: 'ticket does not authorise this recipient' });
  });

  it.each([
    ['another organisation', { organisationId: 'org_b' }],
    ['another provider', { provider: 'telegram' }],
    ['another channel address', { routeKey: 'pn-2' }],
  ])('refuses %s', (_label, override) => {
    const ticket = mintReplyTicket(TARGET, KEY);
    expect(verifyReplyTicket(ticket, { ...TARGET, ...override }, KEY).ok).toBe(false);
  });

  /**
   * A naive `a|b|c` join would let a value containing the separator move a boundary, so a
   * ticket for one target could verify against a different one. The payload is
   * length-prefixed to make that impossible; this is the test that says so.
   */
  it('cannot have its fields smuggled across a boundary', () => {
    const smuggled = mintReplyTicket({ ...TARGET, routeKey: 'pn-1\n27820001111', to: '' }, KEY);
    expect(verifyReplyTicket(smuggled, TARGET, KEY).ok).toBe(false);
  });
});

describe('refusals', () => {
  it('refuses a ticket signed with a different key', () => {
    expect(verifyReplyTicket(mintReplyTicket(TARGET, 'other'), TARGET, KEY).ok).toBe(false);
  });

  it('refuses an expired ticket', () => {
    const ticket = mintReplyTicket(TARGET, KEY);
    const later = new Date(Date.now() + (REPLY_TICKET_TTL_SECONDS + 60) * 1000);
    expect(verifyReplyTicket(ticket, TARGET, KEY, later)).toEqual({
      ok: false,
      reason: 'ticket expired',
    });
  });

  /**
   * An expiry is part of the signed payload, so pushing it out invalidates the signature.
   * Without that, a ticket would be forever.
   */
  it('refuses a ticket whose expiry has been extended', () => {
    const [, expiry, signature] = mintReplyTicket(TARGET, KEY).split('.');
    const extended = `v1.${String(Number(expiry) + 86_400)}.${signature ?? ''}`;
    expect(verifyReplyTicket(extended, TARGET, KEY).ok).toBe(false);
  });

  it.each([
    ['an empty ticket', ''],
    ['a bare signature', 'deadbeef'],
    ['the wrong version', 'v2.9999999999.deadbeef'],
    ['a non-numeric expiry', 'v1.soon.deadbeef'],
  ])('refuses %s', (_label, ticket) => {
    expect(verifyReplyTicket(ticket, TARGET, KEY).ok).toBe(false);
  });

  /**
   * An unconfigured key must refuse everything rather than accept everything. The failure
   * direction of a missing secret is the whole difference between a control and a
   * decoration.
   */
  it('refuses everything when no key is configured', () => {
    expect(verifyReplyTicket(mintReplyTicket(TARGET, KEY), TARGET, '')).toEqual({
      ok: false,
      reason: 'no reply-ticket key configured',
    });
  });
});
