/**
 * A signed permission to reply to one person on one channel.
 *
 * ## The problem this solves
 *
 * `apps/egress` is the only process that can reach the internet, and it accepts a reply
 * addressed to any recipient from anything on `appSecurityGroup`. That makes it an
 * unmetered way out: a compromised worker could pump a tenant's data to an attacker's
 * phone number in four-kilobyte chunks, and nothing in the platform would object.
 *
 * The obvious fix — have egress check that the recipient has a real conversation — needs a
 * database, and egress deliberately has none (§2.28). Giving it one to close this would
 * trade a narrow hole for the much wider one that design exists to prevent.
 *
 * ## Where the authority actually comes from
 *
 * `apps/ingress` is the only component that can *attest* that a number really wrote in:
 * it verified the provider's signature over the inbound message. So ingress mints a
 * ticket naming that sender, and egress verifies it. No lookup, no database, and the
 * attestation travels with the message that justified it.
 *
 * A compromised worker cannot forge a ticket — it has no key — and cannot obtain one for a
 * number that never messaged in. The exfiltration path narrows from "any phone number on
 * earth" to "people who are already talking to this tenant".
 *
 * ## What it deliberately does not cover
 *
 * **The reply text is not signed.** It is written by the agent, freshly, on every turn;
 * binding it would mean ingress predicting the answer. So a compromised worker can still
 * say the wrong thing to a genuine customer. That is a far narrower channel than an
 * arbitrary recipient, and closing it entirely would require the reply to be generated
 * somewhere it cannot be tampered with — which is the whole platform.
 *
 * **It is not single-use.** Egress holds no state, so it cannot remember a spent ticket.
 * The bound is the expiry instead, set to WhatsApp's own 24-hour session window: outside
 * that a free-form reply is refused by Meta anyway, so the ticket expires exactly when the
 * ability to use it does.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Matches WhatsApp's session window; outside it a free-form reply is refused anyway. */
export const REPLY_TICKET_TTL_SECONDS = 24 * 60 * 60;

export interface ReplyTarget {
  organisationId: string;
  provider: string;
  /** OUR address on the provider — the channel the reply goes out through. */
  routeKey: string;
  /** The recipient. This is the field the whole mechanism exists to pin down. */
  to: string;
}

/**
 * What is signed, in a form no field can be smuggled across.
 *
 * Newline-separated with the lengths implied by position: a naive `a|b|c` join lets a
 * value containing the separator move a boundary, so `to = "x\nrouteKey"` could otherwise
 * be made to verify against a different target.
 */
function payload(target: ReplyTarget, expiresAt: number): string {
  return [
    'bmscore-reply-ticket-v1',
    target.organisationId,
    target.provider,
    target.routeKey,
    target.to,
    String(expiresAt),
  ]
    .map((part) => `${String(part.length)}:${part}`)
    .join('\n');
}

export function mintReplyTicket(
  target: ReplyTarget,
  secret: string,
  now: Date = new Date(),
  ttlSeconds: number = REPLY_TICKET_TTL_SECONDS,
): string {
  const expiresAt = Math.floor(now.getTime() / 1000) + ttlSeconds;
  const signature = createHmac('sha256', secret).update(payload(target, expiresAt)).digest('hex');
  return `v1.${String(expiresAt)}.${signature}`;
}

export type ReplyTicketVerification = { ok: true } | { ok: false; reason: string };

/**
 * Whether this ticket authorises a reply to exactly this recipient.
 *
 * Every field of the target is re-derived from the caller's own request and checked
 * against the signature — so changing the recipient invalidates it, which is the point.
 */
export function verifyReplyTicket(
  ticket: string,
  target: ReplyTarget,
  secret: string,
  now: Date = new Date(),
): ReplyTicketVerification {
  if (!secret) return { ok: false, reason: 'no reply-ticket key configured' };

  const [version, expiry, provided] = ticket.split('.');
  if (version !== 'v1' || !expiry || !provided) return { ok: false, reason: 'malformed ticket' };

  const expiresAt = Number(expiry);
  if (!Number.isFinite(expiresAt)) return { ok: false, reason: 'malformed expiry' };
  if (Math.floor(now.getTime() / 1000) > expiresAt) return { ok: false, reason: 'ticket expired' };

  const expected = createHmac('sha256', secret).update(payload(target, expiresAt)).digest('hex');

  // Length first: `timingSafeEqual` throws on a mismatch, and the throw leaks length.
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'ticket does not authorise this recipient' };
  }
  return { ok: true };
}
