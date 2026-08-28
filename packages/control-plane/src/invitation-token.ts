/**
 * Invitation tokens: minted once, stored only as a digest.
 *
 * The whole security property of an invitation link rests on two lines of this file, so
 * they are here rather than inlined in a route handler where a later refactor could
 * quietly write the plaintext somewhere:
 *
 *   **Only the hash is ever persisted.** `createInvitationToken` returns the plaintext
 *   exactly once, to the caller that is about to put it in an email, and the `token_hash`
 *   that goes in the table. Nothing can recover a token from the row — which is why
 *   resending mints a new one instead of sending the old one again.
 *
 *   **The lookup hashes before it queries.** A token arriving from a browser is hashed
 *   and matched against the `by-token-hash` index, so the plaintext never reaches
 *   DynamoDB, a log line, or a query filter.
 *
 * A plain SHA-256 rather than a password hash on purpose. Argon2 and bcrypt exist to
 * make *low-entropy* secrets expensive to guess; this token is 32 bytes from
 * `randomBytes`, so there is nothing to slow down — an attacker with the digest has
 * 2^256 candidates and no dictionary. The comparison is a single indexed lookup, and a
 * deliberately slow one would only make accepting an invitation slow.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * 32 bytes. Well past guessing, and short enough to survive being pasted out of a mail
 * client that has decided to wrap the line.
 */
const TOKEN_BYTES = 32;

/** How long an invitation stays acceptable. */
export const INVITATION_TTL_DAYS = 7;

export interface MintedInvitationToken {
  /** The plaintext. Goes in the email and is never stored. */
  token: string;
  /** What the row carries instead. */
  tokenHash: string;
}

export function createInvitationToken(): MintedInvitationToken {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  return { token, tokenHash: hashInvitationToken(token) };
}

export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Constant-time digest comparison.
 *
 * The index lookup already decides whether a token matches, so this is not on the
 * critical path — it exists for the caller that has two digests in hand and would
 * otherwise reach for `===`, which leaks the length of a common prefix.
 */
export function invitationTokenHashesMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  // timingSafeEqual throws on a length mismatch, which would itself be the leak.
  return left.length === right.length && timingSafeEqual(left, right);
}

/** When an invitation minted now stops being acceptable. */
export function invitationExpiry(now: Date, days: number = INVITATION_TTL_DAYS): string {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * "7 days", for the email — the one place a person sees this number.
 *
 * Derived from the same constant the expiry is, so wording and behaviour cannot drift
 * into telling somebody an invitation lasts a week when it lasts a day.
 */
export function describeInvitationTtl(days: number = INVITATION_TTL_DAYS): string {
  return days === 1 ? '1 day' : `${days} days`;
}

export function isInvitationExpired(expiresAt: string, now: Date = new Date()): boolean {
  return Date.parse(expiresAt) <= now.getTime();
}
