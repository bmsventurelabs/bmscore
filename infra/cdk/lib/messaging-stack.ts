/**
 * Messaging — the workflow queue and the schedule group (plan.md §21, §32, §52).
 *
 * One shared FIFO queue, as line 912 directs, carrying three kinds of work: record
 * events relayed from tenant outboxes, schedule fires from EventBridge Scheduler, and
 * resume signals raised when a human decides an approval. A discriminated `type` field
 * on the message body tells them apart; the worker dispatches on it.
 *
 * FIFO rather than standard because ordering *within one record's history* matters —
 * see `messageGroupId` in `@bmscore/events`, which validates that grouping choice
 * against the workflow semantics rather than assuming it. Deduplication is explicit
 * (`MessageDeduplicationId`), not content-based, because the natural key is the outbox
 * row id and two genuinely distinct events can carry identical bodies.
 */
import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';

export interface MessagingStackProps extends StackProps {
  config: BmsCoreConfig;
}

/**
 * Deliveries before a message is parked in the DLQ.
 *
 * A placeholder, in the same sense as the pool sizes in §11 and the ACU ranges in §10:
 * the right number depends on how often a transient failure resolves within a visibility
 * timeout, which is a Phase 6 load-testing question. Five is chosen only to be clearly
 * more than a blip and clearly less than a loop.
 */
/**
 * Load tested in Phase 6 Stage B and deliberately unchanged — see
 * `docs/load-test-results.md`.
 *
 * At 60 workflow events a minute the queue never held a message: backlog 0, oldest
 * message age 0, worker at 11% CPU. Nothing was redelivered, so nothing reached a
 * second attempt, let alone a fifth. There is no measured basis for moving this, and
 * changing it to look thorough would replace one unvalidated number with another.
 *
 * The number that *would* justify revisiting it is a real redelivery rate under load,
 * which needs failure injected during a run — Stage A tests the mechanism, Stage B
 * tested the throughput, and the combination has not been run.
 */
const MAX_RECEIVE_COUNT = 5;

/**
 * How long a worker has to finish handling a message before it is redelivered.
 *
 * This is the one queue setting that is not arbitrary: a workflow step can run an agent,
 * and a model call is slow. Set too low, a long run is redelivered while the first
 * attempt is still working — which the idempotency key makes safe but wasteful. Also a
 * placeholder pending measurement of real agent latency.
 */
/**
 * Also unchanged, and this one has a measurement behind it.
 *
 * The visibility timeout must exceed how long a handler takes, or SQS redelivers work
 * that is still in progress. Measured event-to-terminal time was a median of 1.9 s and
 * a p95 of 2.6 s, so five minutes is roughly 100x the observed p95 — extravagant, and
 * correctly so: a workflow step may call Bedrock, and `agent.run` has still never been
 * measured under load. Tightening this against a distribution that excludes the slowest
 * step the product has would be sizing to the wrong number.
 */
const VISIBILITY_TIMEOUT = Duration.minutes(5);

/**
 * How long the email sender has to render a template, call the provider and write the
 * log.
 *
 * Comfortably above the provider client's own 10-second timeout, so a hung provider
 * fails on our terms and is redelivered, rather than the message going invisible until
 * SQS decides for us. Nothing like the workflow queue's five minutes, because nothing
 * here calls a model.
 */
const NOTIFICATION_VISIBILITY_TIMEOUT = Duration.seconds(60);

export class MessagingStack extends Stack {
  readonly workflowQueue: sqs.Queue;
  readonly workflowDlq: sqs.Queue;
  /** Outbound email. Standard, not FIFO — see the queue itself for why. */
  readonly notificationsQueue: sqs.Queue;
  readonly notificationsDlq: sqs.Queue;
  readonly scheduleGroup: scheduler.CfnScheduleGroup;
  readonly scheduleGroupName: string;
  /** The role EventBridge Scheduler assumes to put a message on the queue. */
  readonly schedulerExecutionRole: iam.Role;

  constructor(scope: Construct, id: string, props: MessagingStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.workflowDlq = new sqs.Queue(this, 'WorkflowDlq', {
      queueName: `bmscore-${config.stage}-workflow-events-dlq.fifo`,
      fifo: true,
      contentBasedDeduplication: false,
      // Long enough to notice and investigate before the evidence expires.
      retentionPeriod: Duration.days(14),
      enforceSSL: true,
      removalPolicy: config.removalPolicy,
    });

    this.workflowQueue = new sqs.Queue(this, 'WorkflowQueue', {
      queueName: `bmscore-${config.stage}-workflow-events.fifo`,
      fifo: true,
      contentBasedDeduplication: false,
      visibilityTimeout: VISIBILITY_TIMEOUT,
      retentionPeriod: Duration.days(4),
      enforceSSL: true,
      deadLetterQueue: { queue: this.workflowDlq, maxReceiveCount: MAX_RECEIVE_COUNT },
      removalPolicy: config.removalPolicy,
    });

    // ---------------------------------------------------------------------
    // Notifications — outbound email
    // ---------------------------------------------------------------------
    //
    // A second queue rather than a second message type on the first one, and
    // **standard rather than FIFO**. Three reasons, and none of them is preference:
    //
    //   - Email has no ordering requirement. The FIFO queue's whole justification is
    //     that a single record's history must not be reordered; two unrelated emails
    //     have no such relationship.
    //   - A FIFO queue delivers one message group at a time. Sharing the workflow
    //     queue would serialise every email behind record events, so a backlog of
    //     record changes would delay an invitation for no reason.
    //   - It would couple email delivery to the worker's health. The consumer here is
    //     a Lambda outside the VPC; the workflow queue's consumer is a Fargate task
    //     inside it. They must be able to fail independently.
    //
    // Deduplication moves to the sender, which a standard queue's at-least-once
    // delivery requires: the send log is keyed by `message_id`, and a message already
    // marked `sent` is skipped rather than mailed twice.
    this.notificationsDlq = new sqs.Queue(this, 'NotificationsDlq', {
      queueName: `bmscore-${config.stage}-notifications-dlq`,
      retentionPeriod: Duration.days(14),
      enforceSSL: true,
      removalPolicy: config.removalPolicy,
    });

    this.notificationsQueue = new sqs.Queue(this, 'NotificationsQueue', {
      queueName: `bmscore-${config.stage}-notifications`,
      visibilityTimeout: NOTIFICATION_VISIBILITY_TIMEOUT,
      retentionPeriod: Duration.days(4),
      enforceSSL: true,
      deadLetterQueue: { queue: this.notificationsDlq, maxReceiveCount: MAX_RECEIVE_COUNT },
      removalPolicy: config.removalPolicy,
    });

    // A group per stage keeps dev schedules from being listed, or deleted, alongside
    // any other stage's.
    this.scheduleGroupName = `bmscore-${config.stage}-workflows`;
    this.scheduleGroup = new scheduler.CfnScheduleGroup(this, 'WorkflowScheduleGroup', {
      name: this.scheduleGroupName,
    });

    // Distinct from any task role: this is the identity Scheduler itself assumes when a
    // schedule fires, and it can do exactly one thing.
    this.schedulerExecutionRole = new iam.Role(this, 'SchedulerExecutionRole', {
      roleName: `bmscore-${config.stage}-scheduler-execution`,
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', {
        conditions: {
          // Without this any schedule in the account could assume the role. Scoping it
          // to this account is the documented confused-deputy guard.
          StringEquals: { 'aws:SourceAccount': this.account },
        },
      }),
      description: 'Lets EventBridge Scheduler enqueue bmscore workflow schedule fires',
    });
    this.workflowQueue.grantSendMessages(this.schedulerExecutionRole);

    new CfnOutput(this, 'NotificationsQueueUrl', { value: this.notificationsQueue.queueUrl });
    new CfnOutput(this, 'NotificationsDlqUrl', { value: this.notificationsDlq.queueUrl });
    new CfnOutput(this, 'WorkflowQueueUrl', { value: this.workflowQueue.queueUrl });
    new CfnOutput(this, 'WorkflowDlqUrl', { value: this.workflowDlq.queueUrl });
    new CfnOutput(this, 'ScheduleGroupName', { value: this.scheduleGroupName });
    new CfnOutput(this, 'SchedulerExecutionRoleArn', {
      value: this.schedulerExecutionRole.roleArn,
    });
  }
}
