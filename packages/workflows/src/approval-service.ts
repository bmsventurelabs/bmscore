/**
 * Approvals (plan.md §35 lines 1433-1472, §47 lines 1824-1846).
 *
 * The inbox side of the LangGraph interrupt. A node parks the run and writes a pending
 * row; a human resolves that row; the run resumes on the same thread.
 *
 * Recording the decision and resuming the run are deliberately separate. This service
 * only records — it returns the run that now needs resuming, and the caller (an API
 * route) enqueues that work rather than doing it inline. plan.md §37 lists processing
 * approvals as a worker responsibility, and the acceptance scenario requires a parked run
 * to survive a restart: resuming inside the HTTP request that recorded the decision would
 * strand the run if that process exited between the two.
 */
import { ConflictError, NotFoundError } from '@bmscore/shared';
import type { Queryable } from '@bmscore/records';
import type { ApprovalStatus } from './types.js';

export interface ApprovalRecord {
  id: number;
  workflowRunId: number | null;
  workflowKey: string | null;
  stepId: string | null;
  title: string;
  description: string | null;
  status: ApprovalStatus;
  requestedBy: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

interface RawApproval {
  id: string;
  workflow_run_id: string | null;
  workflow_key: string | null;
  step_id: string | null;
  title: string;
  description: string | null;
  status: string;
  requested_by: string | null;
  decided_by: string | null;
  decision_note: string | null;
  created_at: Date | string;
  decided_at: Date | string | null;
}

const SELECT = `
  SELECT a.id::text AS id, a.workflow_run_id::text AS workflow_run_id, w.key AS workflow_key,
         a.step_id, a.title, a.description, a.status, a.requested_by, a.decided_by,
         a.decision_note, a.created_at, a.decided_at
    FROM core.approvals a
    LEFT JOIN core.workflow_runs r ON r.id = a.workflow_run_id
    LEFT JOIN core.workflows w     ON w.id = r.workflow_id
`;

function toApproval(row: RawApproval): ApprovalRecord {
  return {
    id: Number(row.id),
    workflowRunId: row.workflow_run_id === null ? null : Number(row.workflow_run_id),
    workflowKey: row.workflow_key,
    stepId: row.step_id,
    title: row.title,
    description: row.description,
    status: row.status as ApprovalStatus,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    decisionNote: row.decision_note,
    createdAt: iso(row.created_at),
    decidedAt: row.decided_at === null ? null : iso(row.decided_at),
  };
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

export interface DecisionResult {
  approval: ApprovalRecord;
  /** The run to resume, or null for an approval that belongs to no run. */
  workflowRunId: number | null;
}

export class ApprovalService {
  /** The inbox (plan.md §47). Pending first, newest first within that. */
  /**
   * The pending inbox, for one workspace.
   *
   * `workspace_id` is denormalised onto `core.approvals` rather than reached through the
   * run, because `workflow_run_id` is nullable — an ad-hoc approval raised by an agent
   * belongs to no run — and because the inbox wants one indexed predicate rather than a
   * two-hop join on every load.
   */
  async list(
    db: Queryable,
    workspaceId: number,
    options: { status?: ApprovalStatus; limit?: number } = {},
  ) {
    const result = await db.query<RawApproval>(
      `${SELECT}
        WHERE a.workspace_id = $3
          AND ($1::text IS NULL OR a.status = $1)
        ORDER BY (a.status = 'pending') DESC, a.created_at DESC
        LIMIT $2`,
      [options.status ?? null, Math.min(options.limit ?? 50, 200), workspaceId],
    );
    return result.rows.map(toApproval);
  }

  async get(db: Queryable, workspaceId: number, approvalId: number): Promise<ApprovalRecord> {
    const result = await db.query<RawApproval>(
      `${SELECT} WHERE a.id = $1 AND a.workspace_id = $2`,
      [approvalId, workspaceId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError(`No such approval: ${String(approvalId)}`);
    return toApproval(row);
  }

  /**
   * Records a human decision.
   *
   * The `status = 'pending'` guard in the UPDATE is the whole concurrency story: two
   * managers hitting Approve and Reject at the same moment cannot both win, because only
   * one statement finds a pending row. The loser gets a conflict rather than silently
   * overwriting a decision that already resumed a workflow.
   */
  async decide(
    db: Queryable,
    workspaceId: number,
    approvalId: number,
    decision: { status: 'approved' | 'rejected'; decidedBy: string; note?: string },
  ): Promise<DecisionResult> {
    const result = await db.query<RawApproval>(
      // The workspace predicate rides inside the same guarded UPDATE rather than being
      // checked first: one statement means there is no window between "may I?" and "do
      // it", and a decision from outside the workspace is indistinguishable from losing
      // the race, which is the right amount to tell the caller.
      `UPDATE core.approvals
          SET status = $2, decided_by = $3, decision_note = $4, decided_at = now()
        WHERE id = $1 AND status = 'pending' AND workspace_id = $5
        RETURNING id::text AS id, workflow_run_id::text AS workflow_run_id,
                  NULL::text AS workflow_key, step_id, title, description, status,
                  requested_by, decided_by, decision_note, created_at, decided_at`,
      [approvalId, decision.status, decision.decidedBy, decision.note ?? null, workspaceId],
    );

    const row = result.rows[0];
    if (!row) {
      // Also scoped: an approval in another workspace must read as absent here, not
      // as one somebody else already decided.
      const existing = await this.get(db, workspaceId, approvalId);
      throw new ConflictError(
        `This approval was already ${existing.status} by ${existing.decidedBy ?? 'someone else'}.`,
      );
    }

    const approval = toApproval(row);
    return { approval, workflowRunId: approval.workflowRunId };
  }

  /**
   * Creates an approval that belongs to no workflow run.
   *
   * This is what the agent's `request_approval` tool calls (plan.md §28 line 1233).
   * Nothing resumes when it is decided — an agent's turn is over long before a human
   * looks at the inbox — so it is a request for a human judgement that is recorded and
   * auditable, not a control-flow pause.
   */
  async requestAdHoc(
    db: Queryable,
    workspaceId: number,
    input: { title: string; description?: string | null; requestedBy: string },
  ): Promise<ApprovalRecord> {
    const result = await db.query<RawApproval>(
      `INSERT INTO core.approvals (workspace_id, title, description, status, requested_by)
       VALUES ($4, $1, $2, 'pending', $3)
       RETURNING id::text AS id, workflow_run_id::text AS workflow_run_id,
                 NULL::text AS workflow_key, step_id, title, description, status,
                 requested_by, decided_by, decision_note, created_at, decided_at`,
      [input.title, input.description ?? null, input.requestedBy, workspaceId],
    );

    const row = result.rows[0];
    if (!row) throw new Error('approval INSERT returned no row');
    return toApproval(row);
  }
}
