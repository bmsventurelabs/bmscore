/**
 * Verifying and interpreting a provider's delivery webhook.
 *
 * Resend signs webhooks in the Svix format. This implements the verification directly
 * rather than adding the `svix` package, because the whole of it is an HMAC and a
 * timestamp check — and because this code runs in the one Lambda that holds the Resend
 * key, where every dependency is something else to review.
 *
 * ## The three checks, and why each one is load-bearing
 *
 * A webhook endpoint is **unauthenticated and publicly reachable** — that is what a
 * webhook is. Anyone who finds the URL can POST to it, so the signature is the only
 * thing standing between a stranger and the ability to mark any message bounced.
 *
 *   1. **The signature matches**, so the body came from someone holding the secret.
 *   2. **In constant time**, so an attacker cannot recover a valid signature byte by
 *      byte from how long the comparison took.
 *   3. **The timestamp is recent**, so a valid request captured last month cannot be
 *      replayed. A signature alone is replayable forever, which is the mistake this
 *      check exists to prevent.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Svix's tolerance, and a sensible one: long enough for clock skew, short enough to matter. */
const TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

export interface WebhookHeaders {
  id?: string | undefined;
  timestamp?: string | undefined;
  signature?: string | undefined;
}

export type WebhookVerification =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Whether this request really came from the provider.
 *
 * The secret arrives as `whsec_<base64>`; the bytes after the prefix are the key.
 * Signed content is `${id}.${timestamp}.${body}` — the raw body, before any JSON
 * parsing, because re-serialising changes the bytes and therefore the signature.
 */
export function verifyWebhookSignature(
  secret: string,
  headers: WebhookHeaders,
  rawBody: string,
  now: Date = new Date(),
): WebhookVerification {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) {
    return { ok: false, reason: 'missing svix headers' };
  }

  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt)) return { ok: false, reason: 'malformed timestamp' };

  const skew = Math.abs(Math.floor(now.getTime() / 1000) - sentAt);
  if (skew > TIMESTAMP_TOLERANCE_SECONDS) {
    return { ok: false, reason: 'timestamp outside tolerance' };
  }

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest();

  // The header carries a space-separated list of `v1,<base64>` — plural because a
  // secret being rotated is signed with both the old key and the new one, and rejecting
  // the list because its first entry is the one we do not hold would break exactly the
  // rotation the list exists to support.
  for (const candidate of signature.split(' ')) {
    const [version, encoded] = candidate.split(',');
    if (version !== 'v1' || !encoded) continue;

    const provided = Buffer.from(encoded, 'base64');
    // `timingSafeEqual` throws on a length mismatch, which would itself leak length —
    // so the lengths are compared first and a mismatch simply fails to match.
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      return { ok: true };
    }
  }

  return { ok: false, reason: 'no matching signature' };
}

/**
 * The part of a delivery event we act on.
 *
 * Deliberately narrow. The provider sends a rich payload; taking two fields from it
 * means a change to the rest of that payload cannot break parsing, and it keeps
 * recipient data we have no use for out of our logs.
 */
export interface DeliveryEvent {
  status: 'bounced' | 'complained';
  providerMessageId: string;
  reason?: string;
}

interface ResendWebhookBody {
  type?: string;
  data?: { email_id?: string; bounce?: { message?: string }; reason?: string };
}

/**
 * Reads a delivery event, or `undefined` for anything we do not act on.
 *
 * `email.delivered`, `email.opened` and `email.clicked` all arrive here and are all
 * ignored on purpose: the send log records what we did and what went wrong with it, and
 * open tracking is a product decision about surveilling recipients that nobody has made.
 */
export function parseDeliveryEvent(rawBody: string): DeliveryEvent | undefined {
  let body: ResendWebhookBody;
  try {
    body = JSON.parse(rawBody) as ResendWebhookBody;
  } catch {
    return undefined;
  }

  const providerMessageId = body.data?.email_id;
  if (!providerMessageId) return undefined;

  if (body.type === 'email.bounced') {
    return {
      status: 'bounced',
      providerMessageId,
      ...(body.data?.bounce?.message ? { reason: body.data.bounce.message } : {}),
    };
  }

  if (body.type === 'email.complained') {
    return {
      status: 'complained',
      providerMessageId,
      reason: 'The recipient marked this message as spam.',
    };
  }

  return undefined;
}
