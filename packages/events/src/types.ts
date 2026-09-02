/**
 * Event and queue message shapes (plan.md §20 lines 882-908, §21 lines 910-940).
 *
 * The outbox stores domain events; the queue carries work. They are deliberately
 * different shapes: an outbox row is what happened inside one tenant's database, and a
 * queue message is that fact plus enough routing for a worker in a shared fleet to find
 * its way back to the right tenant.
 */

/** Domain events produced by record mutations (plan.md lines 886-891). */
export const RECORD_EVENT_TYPES = ['record.created', 'record.updated', 'record.deleted'] as const;
export type RecordEventType = (typeof RECORD_EVENT_TYPES)[number];

export interface EventActor {
  type: string;
  id: string;
}

/**
 * The body of a record event, as stored in `core.outbox.payload`.
 *
 * `fields` lists the field keys the mutation touched — the same list the audit event
 * records. It is what lets a trigger say "only when Status changes" without the worker
 * having to diff two versions of a record it never saw.
 */
export interface RecordEventPayload {
  collection: string;
  /**
   * The collection's numeric id, and the workspace it belongs to.
   *
   * Both are carried because the *key* is no longer enough on its own. Collection keys
   * are unique per workspace rather than per tenant, so a consumer holding only
   * `collection` cannot tell Sales' `work_orders` from Operations'. The worker needs the
   * workspace to build a scope, and the id to group messages — see `messageGroupId`.
   */
  collection_id: number;
  workspace_id: number;
  record_id: string;
  actor: EventActor;
  fields?: string[];
}

/** One row of `core.outbox`, as the publisher and reconciler see it. */
export interface OutboxEvent {
  id: number;
  eventType: string;
  payload: unknown;
}

// ---------------------------------------------------------------------------
// Queue envelope
// ---------------------------------------------------------------------------

/**
 * Every message carries the organisation id, not just the tenant id.
 *
 * The tenant registry is keyed by organisation (plan.md §6), so the organisation id is
 * what a worker can actually resolve a TenantRuntime from. The tenant id travels
 * alongside it for logging and deduplication, where a stable, opaque identifier is what
 * is wanted.
 */
interface QueueMessageBase {
  tenantId: string;
  organisationId: string;
}

export interface RecordEventMessage extends QueueMessageBase {
  type: 'record_event';
  /** `core.outbox.id` — also the deduplication key. */
  eventId: number;
  eventType: RecordEventType;
  payload: RecordEventPayload;
}

export interface ScheduleFireMessage extends QueueMessageBase {
  type: 'schedule_fire';
  workflowId: number;
  triggerId: number;
  /** ISO instant the schedule was due, supplied by EventBridge Scheduler. */
  scheduledTime: string;
}

export interface WorkflowResumeMessage extends QueueMessageBase {
  type: 'workflow_resume';
  workflowRunId: number;
  resume: {
    status: 'approved' | 'rejected';
    decidedBy: string;
    note?: string;
  };
}

/**
 * One inbound message from a customer-facing channel (§2.29).
 *
 * ## On the existing FIFO queue, not a new one
 *
 * `messaging-stack.ts` gives email its own **standard** queue for three reasons, and all
 * three point the other way here:
 *
 *   - Email has no ordering requirement. A conversation does: two messages from the same
 *     person answered out of order is a visibly broken product.
 *   - A FIFO queue delivers one message group at a time, so sharing it would serialise
 *     email behind record events. Channel messages *want* that serialisation, per
 *     conversation, which is exactly what `messageGroupId` below provides.
 *   - Email's consumer is a Lambda outside the VPC and must fail independently of the
 *     worker. A channel message's consumer **is** the worker: it runs a full agent turn,
 *     against the tenant's database, using the same runtime resolution as a record event.
 *
 * The cost is stated once rather than discovered: `apps/worker/src/queue-consumer.ts`
 * processes a batch sequentially, and an agent turn is slower than a trigger match. The
 * load test measured backlog 0 at 60 events/min with the worker at 11% CPU, so there is
 * no measured basis for a second queue — the tripwire is
 * `ApproximateAgeOfOldestMessage`, and the cheap fix when it trips is grouping a batch by
 * `MessageGroupId` and running groups concurrently, which FIFO permits and the current
 * loop does not exploit.
 *
 * ## What it does not carry
 *
 * No `workspace_id`. `apps/ingress` has no tenant database and must not guess; the worker
 * re-reads the channel row and takes the workspace from there. Nothing about the sender
 * beyond the address needed to reply, and nothing that could be mistaken for an identity
 * — the actor for everything downstream is the channel (§2.29).
 */
export interface ChannelMessage extends QueueMessageBase {
  type: 'channel_message';
  provider: string;
  /** `core.channels.key` in the tenant database. The worker re-reads the row. */
  channelKey: string;
  /** The sender's provider-side address. Admission is decided in the tenant database. */
  from: string;
  text: string;
  /**
   * A SHA-256 of the provider's message id, hex-encoded.
   *
   * Hashed because FIFO caps a deduplication id at 128 characters and a provider id has
   * no such bound — an RFC 5322 Message-ID routinely exceeds it, and a silently truncated
   * dedup id collides across messages rather than failing. The real guard is
   * `UNIQUE (channel_id, provider_message_id)` in the tenant database: the queue's dedup
   * window is five minutes and Meta retries for about thirty.
   */
  providerMessageHash: string;
  /** Kept unhashed for the uniqueness constraint and for tracing a message back. */
  providerMessageId: string;
  providerThreadId?: string;
  sentAt?: number;
  /**
   * A signed permission to reply to this sender, minted by `apps/ingress`.
   *
   * Ingress is the only component that can attest a number really wrote in — it verified
   * the provider's signature over this very message. The worker cannot forge one, so a
   * compromised worker cannot use `apps/egress` to send data to an arbitrary phone
   * number. See `packages/channels/src/reply-ticket.ts`.
   */
  replyTicket: string;
}

export type QueueMessage =
  RecordEventMessage | ScheduleFireMessage | WorkflowResumeMessage | ChannelMessage;

/**
 * FIFO grouping (plan.md lines 918-934, which asks for this to be validated rather than
 * assumed).
 *
 * Validated against the workflow semantics in §§31-36: the only order-sensitive
 * consumers are wait evaluation, which cares about a record's *latest* state, and
 * trigger matching, where events for different records are wholly independent. So
 * ordering is needed *within* one record's history and nowhere wider. Grouping by tenant
 * alone would serialise every unrelated record behind one hot group for no correctness
 * gain; there is nothing finer than a record that two events could race within.
 *
 * "A record" is `(collection_id, record_id)` — the collection *id*, because per-workspace
 * keys mean a key no longer identifies one collection within a tenant.
 *
 * plan.md's own suggested candidate — tenant + record — is therefore correct.
 */
export function messageGroupId(message: QueueMessage): string {
  switch (message.type) {
    case 'record_event':
      // Grouped by collection *id*, not key. Keys are unique per workspace now, so two
      // workspaces' `work_orders` record 5 would otherwise collide into one FIFO group
      // and serialise unrelated records behind each other. Ids stay tenant-unique, so
      // this is also stable across a rename.
      return `${message.tenantId}:${String(message.payload.collection_id)}:${message.payload.record_id}`;
    case 'schedule_fire':
      return `${message.tenantId}:workflow:${message.workflowId}`;
    case 'workflow_resume':
      // Ordered per run: two decisions on one run must not overtake each other.
      return `${message.tenantId}:run:${message.workflowRunId}`;
    case 'channel_message':
      // One conversation is one group: a person's second message must not be answered
      // before their first. Scoped to the sender rather than the channel, so a busy
      // public channel does not serialise every customer behind one slow agent turn.
      return `${message.tenantId}:chan:${message.channelKey}:${message.from}`;
  }
}

/**
 * The deduplication key (plan.md lines 918-923 suggests the outbox event id).
 *
 * The tenant id has to be part of it. Deduplication is scoped to the whole queue, not to
 * a message group, and `core.outbox.id` is a per-tenant BIGSERIAL — every tenant has a
 * row 1. Without the prefix, the second tenant to emit its first event would have that
 * event silently swallowed as a duplicate.
 */
export function messageDeduplicationId(message: QueueMessage): string {
  switch (message.type) {
    case 'record_event':
      return `${message.tenantId}:outbox:${message.eventId}`;
    case 'schedule_fire':
      // One fire per trigger per due time; a Scheduler retry repeats all three.
      return `${message.tenantId}:fire:${message.triggerId}:${message.scheduledTime}`;
    case 'workflow_resume':
      return `${message.tenantId}:resume:${message.workflowRunId}:${message.resume.status}`;
    case 'channel_message':
      // The hash, not the id: FIFO caps this at 128 characters and a provider message id
      // has no such bound. See `ChannelMessage.providerMessageHash`.
      return `${message.tenantId}:chan:${message.providerMessageHash}`;
  }
}
