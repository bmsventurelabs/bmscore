/**
 * The concrete `WorkflowNotifier`: turns a parked approval and a failed run into bell
 * entries.
 *
 * It lives here rather than in `@bmscore/workflows` because that package should not
 * know how a notification is stored — and because the alternative, importing `inbox`
 * there, would make every consumer of the workflow runner carry the notification schema
 * whether or not it wants a bell.
 *
 * **Nothing in this file may throw.** Both hooks are called after the thing they
 * describe has already been written: the approval row exists, the run is already marked
 * failed. A notification that cannot be delivered is a missing line in a list; an
 * exception here would turn it into a failed workflow.
 */
import { boundQueryable } from '@bmscore/records';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { Logger } from '@bmscore/shared';
import { NotificationService } from './notification-service.js';
import { approvalRecipients, failureRecipients } from './recipients.js';
import type { NewNotification } from './types.js';

export interface InboxWorkflowNotifierOptions {
  connections: TenantConnectionManager;
  notifications?: NotificationService;
  logger?: Logger;
}

export class InboxWorkflowNotifier {
  private readonly notifications: NotificationService;

  constructor(private readonly options: InboxWorkflowNotifierOptions) {
    this.notifications = options.notifications ?? new NotificationService();
  }

  async approvalRequested(input: {
    scope: WorkspaceScope;
    runId: number;
    stepId: string | null;
  }): Promise<void> {
    await this.safely('approval.requested', async () => {
      const db = boundQueryable(this.options.connections, input.scope.runtime);

      // The approval row is read rather than reconstructed from the interrupt payload:
      // the row is what a person will click through to, and the title on it is the one
      // that has already been through `ON CONFLICT DO NOTHING` — so a resumed run that
      // reran the insert notifies about the approval that exists, not the one it just
      // tried to write.
      const approval = await db.query<{ id: string; title: string; description: string | null }>(
        `SELECT id::text AS id, title, description
           FROM core.approvals
          WHERE workflow_run_id = $1
            AND ($2::text IS NULL OR step_id = $2)
            AND status = 'pending'
          ORDER BY created_at DESC
          LIMIT 1`,
        [input.runId, input.stepId],
      );

      const row = approval.rows[0];
      if (!row) return;

      const recipients = await approvalRecipients(db, input.scope.workspaceId);

      await this.notifications.deliver(
        db,
        recipients.map(
          (userId): NewNotification => ({
            workspaceId: input.scope.workspaceId,
            userId,
            kind: 'approval.requested',
            title: row.title,
            body: row.description,
            link: '/approvals',
            resourceType: 'approval',
            resourceId: row.id,
            // One entry per person per approval, however many times the run resumes
            // through this step.
            dedupeKey: `approval:${row.id}`,
          }),
        ),
        { logger: this.options.logger },
      );
    });
  }

  async runFailed(input: {
    scope: WorkspaceScope;
    runId: number;
    workflowKey: string;
    error: string;
  }): Promise<void> {
    await this.safely('workflow.failed', async () => {
      const db = boundQueryable(this.options.connections, input.scope.runtime);
      const recipients = await failureRecipients(db, input.scope.workspaceId);

      await this.notifications.deliver(
        db,
        recipients.map(
          (userId): NewNotification => ({
            workspaceId: input.scope.workspaceId,
            userId,
            kind: 'workflow.failed',
            title: `${input.workflowKey} failed`,
            // Truncated: an error can be a stack trace, and a bell is not a log viewer.
            // The run detail page is where the whole thing lives, and the link goes there.
            body: input.error.slice(0, 280),
            link: `/activity/${encodeURIComponent(input.scope.workspaceKey)}/${String(input.runId)}`,
            resourceType: 'workflow_run',
            resourceId: String(input.runId),
            dedupeKey: `run-failed:${String(input.runId)}`,
          }),
        ),
        { logger: this.options.logger },
      );
    });
  }

  /** One place that swallows, so neither hook above has to remember to. */
  private async safely(what: string, operation: () => Promise<void>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      this.options.logger?.error('could not raise notification', { kind: what, error });
    }
  }
}
