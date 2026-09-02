/**
 * Constant-time comparison and the replay window, shared by every adapter.
 *
 * `packages/notifications/src/webhook.ts` already implements exactly this reasoning for
 * Resend's Svix signatures, and its three points hold verbatim here — a webhook endpoint
 * is unauthenticated and publicly reachable, so the signature is the only thing between a
 * stranger and the ability to speak as a customer:
 *
 *   1. the signature matches, so the body came from someone holding the secret;
 *   2. in constant time, so a valid signature cannot be recovered byte by byte from how
 *      long the comparison took;
 *   3. the timestamp is recent, so a request captured last month cannot be replayed.
 *
 * These live here rather than being imported from `@bmscore/notifications` because that
 * package pulls in DynamoDB and SQS clients for the email log, and `apps/ingress` is
 * deliberately a service with three IAM grants and no database. Sharing the *reasoning*
 * without sharing the dependency is the right trade; sharing neither would be the third
 * hand-rolled HMAC in this codebase, which is what the plan set out to avoid.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Slack's documented tolerance, and the same one Svix uses. */
export const REPLAY_TOLERANCE_SECONDS = 5 * 60;

/**
 * Length-checked constant-time equality over two hex or base64 strings.
 *
 * `timingSafeEqual` **throws** on a length mismatch, and the throw itself leaks length —
 * so lengths are compared first and a mismatch simply fails to match, exactly as
 * `verifyWebhookSignature` does.
 */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** HMAC-SHA256 of `payload` under `secret`, hex-encoded. */
export function hmacHex(secret: string, payload: Buffer | string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Whether a provider-supplied timestamp is inside the replay window.
 *
 * Absolute difference, not "not older than": a request from the future is as suspicious
 * as one from the past, and a clock that far out is a problem either way.
 */
export function withinReplayWindow(
  timestampSeconds: number,
  now: Date = new Date(),
  toleranceSeconds: number = REPLAY_TOLERANCE_SECONDS,
): boolean {
  if (!Number.isFinite(timestampSeconds)) return false;
  return Math.abs(Math.floor(now.getTime() / 1000) - timestampSeconds) <= toleranceSeconds;
}
