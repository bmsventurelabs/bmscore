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

export type QueueMessage = RecordEventMessage | ScheduleFireMessage | WorkflowResumeMessage;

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
 * plan.md's own suggested candidate — tenant + record — is therefore correct.
 */
export function messageGroupId(message: QueueMessage): string {
  switch (message.type) {
    case 'record_event':
      return `${message.tenantId}:${message.payload.collection}:${message.payload.record_id}`;
    case 'schedule_fire':
      return `${message.tenantId}:workflow:${message.workflowId}`;
    case 'workflow_resume':
      // Ordered per run: two decisions on one run must not overtake each other.
      return `${message.tenantId}:run:${message.workflowRunId}`;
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
  }
}
