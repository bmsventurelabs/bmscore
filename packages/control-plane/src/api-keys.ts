/**
 * API keys: programmatic access, which this platform has never had.
 *
 * Every call today needs an interactive Cognito session, which makes a CI job, a
 * scheduled sync or a customer's own integration impossible. This is that gap.
 *
 * ## The token design is Stage 3's, deliberately
 *
 * An API key is the same shape as an invitation token and for the same reasons: 32 bytes
 * from `randomBytes`, stored only as a SHA-256, compared by hashing the presented value
 * and matching an index. A plain digest rather than a password hash, because there is no
 * dictionary to defend against — see `invitation-token.ts`, which states the full
 * argument once so this file does not have to.
 *
 * Two things differ, and both are about a key living for months rather than a week:
 *
 *   **A visible prefix.** The key reads `bmsk_<id>_<secret>`. The `bmsk_` marks it as a
 *   credential to a secret scanner — GitHub's push protection matches on prefixes, and a
 *   key with no distinguishing shape is one nobody's tooling can find in a commit. The
 *   id lets a lookup be a point read rather than an index scan, and lets a leaked key be
 *   identified from a log line that captured only the prefix.
 *
 *   **A last-used timestamp.** An invitation is used once; a key is used forever, and
 *   "which of these 14 keys can I safely revoke?" is unanswerable without it. Written
 *   lazily — see `shouldTouch` — because updating a row on every authenticated request
 *   would put a DynamoDB write in front of the whole API.
 *
 * ## What a key can do, and what it deliberately cannot
 *
 * A key carries **one organisation and one role**, and the role may not exceed the role
 * of whoever created it. It is a delegation, not an escalation: an admin cannot mint an
 * owner key and let a script do what they cannot.
 *
 * A key may **not** be used to manage keys, or members, or anything else in the control
 * plane. §2.11 declines to invent a platform-operator identity as a side effect of a
 * feature, and the same reasoning applies one level down: a credential that can mint
 * more of itself is a credential that cannot be contained by revoking it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

const IdSchema = z.string().regex(/^[0-9a-z]{26}$/, 'must be a 26-character bmscore id');
const IsoDateSchema = z.string().datetime();

/**
 * Marks the string as a bmscore key to a secret scanner.
 *
 * Chosen to be unmistakable and greppable. A credential with no distinguishing shape is
 * one that push protection, log scrubbers and `git-secrets` cannot be taught to find.
 */
export const API_KEY_PREFIX = 'bmsk';

/** Roles a key may carry. `owner` is absent — see the file header. */
export const ApiKeyRoleSchema = z.enum(['admin', 'member']);
export type ApiKeyRole = z.infer<typeof ApiKeyRoleSchema>;

export const ApiKeySchema = z.object({
  organisation_id: IdSchema,
  api_key_id: IdSchema,
  name: z.string().min(1).max(120),
  role: ApiKeyRoleSchema,
  /** SHA-256 of the secret half, hex. Never the secret. */
  token_hash: z.string().regex(/^[0-9a-f]{64}$/),
  /**
   * The `user_id` this key acts as.
   *
   * A key is not an identity of its own: every record it writes is attributed to the
   * person who created it, and every audit row names them. That is what keeps "who did
   * this?" answerable after a key has been revoked and forgotten — an actor id pointing
   * at a deleted key would be a dead end in the one place that must not have any.
   */
  created_by: z.string().min(1),
  created_at: IsoDateSchema,
  /** Lazily written — see `shouldTouch`. Absent means never used. */
  last_used_at: IsoDateSchema.optional(),
  /** Set when revoked. A revoked key is kept, so the audit trail still resolves it. */
  revoked_at: IsoDateSchema.optional(),
  revoked_by: z.string().min(1).optional(),
  /** Optional expiry. Absent means it lives until revoked. */
  expires_at: IsoDateSchema.optional(),
});
export type ApiKey = z.infer<typeof ApiKeySchema>;

export interface MintedApiKey {
  /** Shown exactly once. Never stored, never logged, never recoverable. */
  token: string;
  tokenHash: string;
  apiKeyId: string;
}

/**
 * Mints a key.
 *
 * The id travels *inside* the token so presenting it is a point read rather than a scan
 * of an index — and so a key found in a log or a commit can be identified without the
 * secret half being known to whoever found it.
 */
export function createApiKey(apiKeyId: string): MintedApiKey {
  const secret = randomBytes(32).toString('base64url');
  const token = `${API_KEY_PREFIX}_${apiKeyId}_${secret}`;
  return { token, tokenHash: hashApiKey(token), apiKeyId };
}

export function hashApiKey(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Pulls the id out of a presented key, without trusting the rest of it.
 *
 * Returns `undefined` for anything that is not shaped like one of ours, so a malformed
 * `Authorization` header costs a regex and not a database round trip.
 */
export function parseApiKey(token: string): { apiKeyId: string } | undefined {
  const match = new RegExp(`^${API_KEY_PREFIX}_([0-9a-z]{26})_([A-Za-z0-9_-]{20,})$`).exec(
    token.trim(),
  );
  return match?.[1] ? { apiKeyId: match[1] } : undefined;
}

/** Whether a presented key is usable right now, and why not when it is not. */
export function apiKeyRefusal(key: ApiKey, now: Date = new Date()): string | undefined {
  if (key.revoked_at !== undefined) return 'This API key has been revoked';
  if (key.expires_at !== undefined && Date.parse(key.expires_at) <= now.getTime()) {
    return 'This API key has expired';
  }
  return undefined;
}

/**
 * How stale `last_used_at` is allowed to get: one hour.
 *
 * Writing it on every request would put a DynamoDB write in front of every authenticated
 * call in the platform, to serve a column whose only reader is a person deciding which
 * of their keys is dead. An hour's resolution answers that question exactly as well and
 * costs one write per key per hour.
 */
const TOUCH_INTERVAL_MS = 60 * 60_000;

export function shouldTouch(key: ApiKey, now: Date = new Date()): boolean {
  if (key.last_used_at === undefined) return true;
  return now.getTime() - Date.parse(key.last_used_at) > TOUCH_INTERVAL_MS;
}
