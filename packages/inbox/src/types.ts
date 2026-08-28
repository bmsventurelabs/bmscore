/**
 * In-app notifications.
 *
 * ## Why this is not `@bmscore/notifications`
 *
 * That package is **email**, and `decisions.md` §4's naming rule applies here in
 * reverse: one word cannot mean two things. The decisive reason is not naming though —
 * `apps/email-sender` imports `@bmscore/notifications` and is a Lambda with **no VPC
 * attachment**, so it cannot reach a tenant database at all. Putting tenant-DB code in
 * that package would hand the one deployable that must stay outside the VPC a
 * dependency it could never use, and would grow its image to carry it.
 *
 * So: `notifications` is what leaves the platform, `inbox` is what stays in it.
 */
import { z } from 'zod';

/**
 * What a notification is about.
 *
 * A closed union rather than a free string, for the same reason `EmailTemplateKey` is:
 * a caller naming a kind that no renderer knows about should fail at compile time, not
 * produce a bell entry with no icon and no link.
 */
export const NOTIFICATION_KINDS = [
  'approval.requested',
  'workflow.failed',
  'member.joined',
] as const;
export const NotificationKindSchema = z.enum(NOTIFICATION_KINDS);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

export interface Notification {
  id: string;
  /** `null` for organisation-level news, which belongs to no workspace. */
  workspaceId: number | null;
  userId: string;
  kind: NotificationKind;
  title: string;
  body: string | null;
  /** A path within the app, never an absolute URL — see migration 0009. */
  link: string | null;
  resourceType: string | null;
  resourceId: string | null;
  readAt: Date | null;
  createdAt: Date;
}

/** One notification to write, before it has an id. */
export interface NewNotification {
  workspaceId: number | null;
  userId: string;
  kind: NotificationKind;
  title: string;
  body?: string | null;
  link?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  /**
   * Makes a repeat delivery a no-op.
   *
   * Set it whenever the event has a natural identity — `approval:41`, `run:usr_9` — and
   * leave it unset when repetition is meaningful. The worker consumes from an
   * at-least-once queue and the outbox reconciler republishes, so anything without a key
   * will eventually appear twice in somebody's bell.
   */
  dedupeKey?: string | null;
}

/** The bell: what to show, and the number on the badge. */
export interface NotificationPage {
  notifications: Notification[];
  unread: number;
}
