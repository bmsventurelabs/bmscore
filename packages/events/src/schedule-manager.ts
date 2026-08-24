/**
 * EventBridge Scheduler management for scheduled workflow triggers (plan.md §32).
 *
 *     EventBridge Scheduler → SQS → worker → TenantRuntime → LangGraph workflow
 *
 * AWS documents SQS as a Scheduler target (line 1350), so a schedule needs no Lambda
 * and no polling: it puts a `schedule_fire` message on the same queue everything else
 * arrives on, and the worker's existing dispatch handles it.
 *
 * Schedules are created by the API at publish time, symmetric with how an agent is
 * published. That keeps the human's synchronous action — "make this schedule live" —
 * in the process handling their request, where a failure can be reported to them,
 * rather than deferred into a queue where it would fail silently.
 *
 * This lives beside the queue publisher because it is the same concern: how work gets
 * from AWS's messaging services to this platform's worker.
 */
import {
  ConflictException,
  CreateScheduleCommand,
  DeleteScheduleCommand,
  FlexibleTimeWindowMode,
  ResourceNotFoundException,
  SchedulerClient,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import type { Logger } from '@bmscore/shared';

export interface ScheduleTarget {
  organisationId: string;
  tenantId: string;
  workflowId: number;
  triggerId: number;
}

export interface ScheduleManagerOptions {
  client?: SchedulerClient;
  region?: string;
  groupName: string;
  queueArn: string;
  /** The role Scheduler assumes to write to the queue — created by MessagingStack. */
  executionRoleArn: string;
  logger?: Logger;
}

export interface ScheduleManager {
  upsert(target: ScheduleTarget, expression: string, timezone?: string): Promise<string>;
  remove(scheduleName: string): Promise<void>;
}

export class EventBridgeScheduleManager implements ScheduleManager {
  private readonly client: SchedulerClient;

  constructor(private readonly options: ScheduleManagerOptions) {
    this.client =
      options.client ?? new SchedulerClient(options.region ? { region: options.region } : {});
  }

  /**
   * Creates or replaces the schedule behind one trigger, returning its name.
   *
   * The name is derived from the trigger id rather than random, so a republished
   * workflow updates its schedule instead of accumulating a second one that fires the
   * same automation twice.
   */
  async upsert(target: ScheduleTarget, expression: string, timezone?: string): Promise<string> {
    const name = scheduleNameFor(target.triggerId, target.tenantId);

    // The payload the worker will receive. `<aws.scheduler.scheduled-time>` is
    // substituted by Scheduler at fire time, which is what gives each occurrence a
    // stable identity to deduplicate a retried fire against.
    const input = JSON.stringify({
      type: 'schedule_fire',
      tenantId: target.tenantId,
      organisationId: target.organisationId,
      workflowId: target.workflowId,
      triggerId: target.triggerId,
      scheduledTime: '<aws.scheduler.scheduled-time>',
    });

    const parameters = {
      Name: name,
      GroupName: this.options.groupName,
      ScheduleExpression: expression,
      ...(timezone ? { ScheduleExpressionTimezone: timezone } : {}),
      // OFF means "fire at the scheduled time"; a flexible window would let AWS shift
      // the fire by minutes, which is wrong for a business schedule a user chose.
      FlexibleTimeWindow: { Mode: FlexibleTimeWindowMode.OFF },
      Target: {
        Arn: this.options.queueArn,
        RoleArn: this.options.executionRoleArn,
        Input: input,
        // The queue is FIFO, so a group is mandatory. One group per trigger keeps a
        // slow workflow from blocking an unrelated schedule.
        SqsParameters: {
          MessageGroupId: `${target.tenantId}:workflow:${String(target.workflowId)}`,
        },
      },
    };

    try {
      await this.client.send(new CreateScheduleCommand(parameters));
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      // Already there — this is a republish, so update it in place.
      await this.client.send(new UpdateScheduleCommand(parameters));
    }

    this.options.logger?.info('workflow schedule upserted', {
      tenant_id: target.tenantId,
      trigger_id: target.triggerId,
      schedule_name: name,
      expression,
    });

    return name;
  }

  /** Removes a schedule. A schedule that is already gone is a success, not an error. */
  async remove(scheduleName: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteScheduleCommand({ Name: scheduleName, GroupName: this.options.groupName }),
      );
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return;
      throw error;
    }
  }
}

/**
 * Schedule names are `[0-9a-zA-Z-_.]{1,64}`, so the tenant id is sanitised into them.
 *
 * Including the tenant matters: schedule names are unique within a group, and one group
 * serves the whole stage. Two tenants whose trigger ids collide — which they will, since
 * each tenant's ids start at 1 — would otherwise overwrite each other's schedules.
 */
export function scheduleNameFor(triggerId: number, tenantId: string): string {
  const safeTenant = tenantId.replace(/[^0-9a-zA-Z\-_.]/g, '').slice(0, 40);
  return `wf-${safeTenant}-${String(triggerId)}`;
}

/** Collects schedules instead of creating them — local development and tests. */
export class InMemoryScheduleManager implements ScheduleManager {
  readonly schedules = new Map<string, { expression: string; target: ScheduleTarget }>();

  upsert(target: ScheduleTarget, expression: string): Promise<string> {
    const name = scheduleNameFor(target.triggerId, target.tenantId);
    this.schedules.set(name, { expression, target });
    return Promise.resolve(name);
  }

  remove(scheduleName: string): Promise<void> {
    this.schedules.delete(scheduleName);
    return Promise.resolve();
  }
}
