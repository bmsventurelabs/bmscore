/**
 * WorkflowRunner — starting, pausing and resuming runs.
 *
 * **How an interrupt actually surfaces.** plan.md §35 describes the mechanism but not
 * the JavaScript API, and the obvious guess is wrong. Probed against
 * `@langchain/langgraph@1.4.12`, `invoke()` and `stream()` do **not** throw when a node
 * calls `interrupt()`. They return normally, with the pending interrupts under an
 * `__interrupt__` key on the returned state, and `getState(config).next` naming the node
 * that is parked. So this file never wraps execution in a `try/catch` hoping to catch a
 * `GraphInterrupt`: it runs the graph and then *asks* whether the thread is parked. A
 * catch-based implementation would have treated every pause as a completion and marked
 * waiting runs `succeeded`.
 *
 * The same probe confirmed the rule line 1457 states: a resumed node reruns **from its
 * beginning**, so the row-writing statements before `interrupt()` execute again. That is
 * why the approval and wait inserts are upserts (see `node-registry.ts`).
 *
 * **Idempotency.** Phase 4's acceptance criterion is that a retried event must not start
 * a second run. SQS redelivers by design, so the guard cannot live in application logic
 * that could lose a race — it is a unique index on `workflow_runs.idempotency_key`
 * (migration 0005), and `startRun` treats a conflict as "already started" rather than an
 * error.
 */
import { Command } from '@langchain/langgraph';
import { randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError, type Logger } from '@bmscore/shared';
import type { WorkspaceScope } from '@bmscore/workspaces';
import { createLangGraphCheckpointer, type TenantConnectionManager } from '@bmscore/tenant-db';
import {
  assertExecutionCapacity,
  boundQueryable,
  withTransaction,
  type Actor,
  type RecordEngine,
} from '@bmscore/records';
import { SUBSCRIPTION_PLANS } from '@bmscore/control-plane';
import { compileWorkflow } from './compiler.js';
import { getPublishedDefinition } from './repository.js';
import { waitKey } from './node-registry.js';
import type {
  AgentRunner,
  WorkflowRunRecord,
  WorkflowRunStatus,
  WorkflowTriggerPayload,
} from './types.js';

/**
 * Told when a run parks on an approval, and when one fails.
 *
 * An interface rather than a direct dependency on `@bmscore/inbox`, for the same reason
 * `TrashPurger` is one: the runner should not know how a notification is stored, and a
 * test should be able to assert "this parked run announced itself" without a database.
 *
 * Every method must swallow its own failures. A notification is a courtesy attached to
 * something that already happened — an approval already written, a run already marked
 * failed — and the run must not be reported differently because the bell could not be
 * updated.
 */
export interface WorkflowNotifier {
  approvalRequested(input: {
    scope: WorkspaceScope;
    runId: number;
    stepId: string | null;
  }): Promise<void>;
  runFailed(input: {
    scope: WorkspaceScope;
    runId: number;
    workflowKey: string;
    error: string;
  }): Promise<void>;
}

export interface WorkflowRunnerOptions {
  connections: TenantConnectionManager;
  recordEngine: RecordEngine;
  agents?: AgentRunner;
  logger?: Logger;
  /** Absent means nothing is told, which is what every test that does not care gets. */
  notifier?: WorkflowNotifier;
}

export interface StartRunOptions {
  scope: WorkspaceScope;
  workflowKey: string;
  trigger: WorkflowTriggerPayload;
  actor: Actor;
  /** Absent for manual runs, where starting twice is a legitimate thing to do. */
  idempotencyKey?: string;
  requestId?: string;
}

export interface StartRunResult {
  runId: number;
  status: WorkflowRunStatus;
  /** False when an existing run was found for the same idempotency key. */
  started: boolean;
}

/** The shape LangGraph returns for a parked thread. */
interface InterruptValue {
  kind?: string;
  stepId?: string;
  [key: string]: unknown;
}

export class WorkflowRunner {
  constructor(private readonly options: WorkflowRunnerOptions) {}

  /**
   * Starts a run, or returns the existing one if this event has already been handled.
   */
  async startRun(options: StartRunOptions): Promise<StartRunResult> {
    const { scope, workflowKey, trigger, actor } = options;
    const db = boundQueryable(this.options.connections, scope.runtime);
    const published = await getPublishedDefinition(db, workflowKey, scope.workspaceId);

    const threadId = `wf_${randomUUID()}`;

    /**
     * The capacity check and the insert share one transaction, and they must.
     *
     * `assertExecutionCapacity` takes a transaction-scoped advisory lock, counts what is
     * running, and refuses if the tenant is at its plan's limit. Checking in one
     * transaction and inserting in another would make the check meaningless — two
     * callers would both count nine, both pass, and both insert. This is
     * `TenantExecutionPolicy` from plan.md §38; see `execution-policy.ts` for why the
     * tenant's own database is a strict enough coordination point that no distributed
     * semaphore is needed.
     *
     * `execute()` runs *after* this commits. Holding a transaction — and an advisory
     * lock — open across a workflow that may call an agent and park on an approval would
     * serialise the whole tenant behind one run, which is the opposite of the fairness
     * this is for.
     */
    const inserted = await withTransaction(
      this.options.connections,
      scope.runtime,
      async (client) => {
        await assertExecutionCapacity(
          client,
          'workflow runs',
          SUBSCRIPTION_PLANS[scope.runtime.planKey]?.limits,
          scope.runtime.planKey,
        );

        return client.query<{ id: string }>(
          `INSERT INTO core.workflow_runs
             (workflow_id, workflow_version, thread_id, status, trigger_type, input, idempotency_key)
           VALUES ($1, $2, $3, 'running', $4, $5::jsonb, $6)
           ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL
           DO NOTHING
           RETURNING id::text AS id`,
          [
            published.workflow.id,
            published.version,
            threadId,
            trigger.type,
            JSON.stringify(trigger),
            options.idempotencyKey ?? null,
          ],
        );
      },
    );

    const newRunId = inserted.rows[0]?.id;
    if (!newRunId) {
      // The unique index rejected it, so this exact event already produced a run. That
      // is the normal path on an SQS redelivery, not an error.
      const existing = await this.options.connections.query<{ id: string; status: string }>(
        scope.runtime,
        `SELECT id::text AS id, status FROM core.workflow_runs WHERE idempotency_key = $1`,
        [options.idempotencyKey],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new ConflictError('Could not start the workflow run, and no existing run was found.');
      }

      this.options.logger?.info('workflow run already exists for this event', {
        tenant_id: scope.runtime.tenantId,
        workflow_key: workflowKey,
        workflow_run_id: row.id,
      });
      return { runId: Number(row.id), status: row.status as WorkflowRunStatus, started: false };
    }

    const runId = Number(newRunId);
    const status = await this.execute(
      scope,
      runId,
      threadId,
      workflowKey,
      actor,
      {
        trigger,
        results: {},
        completed: [],
      },
      options.requestId,
    );

    return { runId, status, started: true };
  }

  /**
   * Resumes a parked run with the value its `interrupt()` was waiting for.
   *
   * Called from the worker rather than from an API request handler: plan.md §37 lists
   * "process approvals" as a worker responsibility, and the acceptance scenario requires
   * the run to survive a worker restart while parked. Resuming inside the request that
   * recorded the decision would put that durability back in the hands of a process that
   * is free to exit as soon as it has replied.
   */
  async resumeRun(
    scope: WorkspaceScope,
    runId: number,
    resumeValue: unknown,
    actor: Actor,
  ): Promise<WorkflowRunStatus> {
    const run = await this.getRun(scope, runId);

    if (run.status !== 'waiting') {
      // Already resumed — a redelivered resume message, or two approvals racing.
      this.options.logger?.info('ignoring resume for a run that is not waiting', {
        tenant_id: scope.runtime.tenantId,
        workflow_run_id: runId,
        status: run.status,
      });
      return run.status;
    }

    await this.setStatus(scope, runId, 'running', null, null);

    return this.execute(
      scope,
      runId,
      run.threadId,
      run.workflowKey,
      actor,
      new Command({ resume: resumeValue }),
    );
  }

  /**
   * Runs the graph and records where it stopped.
   *
   * `input` is either the initial state or a `Command` carrying a resume value —
   * LangGraph accepts both in the same position.
   */
  private async execute(
    scope: WorkspaceScope,
    runId: number,
    threadId: string,
    workflowKey: string,
    actor: Actor,
    input: unknown,
    requestId?: string,
  ): Promise<WorkflowRunStatus> {
    const db = boundQueryable(this.options.connections, scope.runtime);
    const config = { configurable: { thread_id: threadId } };

    try {
      const published = await getPublishedDefinition(db, workflowKey, scope.workspaceId);
      const checkpointer = await createLangGraphCheckpointer(
        this.options.connections,
        scope.runtime,
      );

      const graph = compileWorkflow({
        definition: published.definition,
        checkpointer,
        context: {
          scope,
          runId,
          connections: this.options.connections,
          recordEngine: this.options.recordEngine,
          ...(this.options.agents ? { agents: this.options.agents } : {}),
          actor,
          ...(requestId ? { requestId } : {}),
          ...(this.options.logger ? { logger: this.options.logger } : {}),
          startChildWorkflow: async (childKey, childInput) => {
            const child = await this.startRun({
              scope,
              workflowKey: childKey,
              trigger: { type: 'workflow', input: childInput },
              actor,
              // Deterministic, so a replayed parent step cannot fan out a second child.
              idempotencyKey: `child:${String(runId)}:${childKey}`,
            });
            return child.runId;
          },
        },
      });

      const result = (await graph.invoke(input as never, config)) as Record<string, unknown>;

      // Authoritative check: is the thread parked, or did it finish?
      const snapshot = await graph.getState(config);
      const parked = snapshot.next.length > 0;

      if (parked) {
        const pending = interruptOf(result, snapshot);
        await this.setStatus(scope, runId, 'waiting', null, {
          waiting_on: pending?.kind ?? 'unknown',
          step_id: pending?.stepId ?? null,
        });

        this.options.logger?.info('workflow run parked', {
          tenant_id: scope.runtime.tenantId,
          workflow_run_id: runId,
          step_id: pending?.stepId,
          waiting_on: pending?.kind,
        });

        // Only for approvals. A run parked on `wait.record` is waiting for the world to
        // change, not for a person to act — telling somebody about it would be asking
        // them to do something there is nothing to do about.
        if (pending?.kind === 'approval') {
          await this.options.notifier?.approvalRequested({
            scope,
            runId,
            stepId: pending.stepId ?? null,
          });
        }
        return 'waiting';
      }

      await this.setStatus(scope, runId, 'succeeded', null, {
        results: result.results ?? {},
        completed: result.completed ?? [],
      });
      return 'succeeded';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.setStatus(scope, runId, 'failed', message, null);

      this.options.logger?.error('workflow run failed', {
        tenant_id: scope.runtime.tenantId,
        workflow_run_id: runId,
        workflow_key: workflowKey,
        error: message,
      });

      await this.options.notifier?.runFailed({ scope, runId, workflowKey, error: message });
      return 'failed';
    }
  }

  // -------------------------------------------------------------------------
  // Waits
  // -------------------------------------------------------------------------

  /**
   * Wakes any run parked on a record that just changed (plan.md §36).
   *
   * The wait's condition is evaluated against the record's *current* state, read through
   * RecordEngine, rather than against the event payload. The payload says which fields
   * changed, not what they changed to, and re-reading is both simpler and correct when
   * several updates arrive close together.
   */
  async evaluateWaits(
    scope: WorkspaceScope,
    event: { collection: string; recordId: string; fields?: readonly string[] },
    actor: Actor,
  ): Promise<number> {
    const candidates = await this.options.connections.query<{
      id: string;
      workflow_run_id: string;
      step_id: string;
      payload: { equals?: unknown; field?: string } | null;
    }>(
      scope.runtime,
      `SELECT w.id::text              AS id,
              w.workflow_run_id::text AS workflow_run_id,
              w.step_id,
              w.payload
         FROM core.workflow_waits w
         JOIN core.workflow_runs r ON r.id = w.workflow_run_id
         JOIN core.workflows f ON f.id = r.workflow_id
        WHERE w.status = 'waiting'
          AND w.wait_type = 'record'
          AND w.wait_key LIKE $1
          AND r.status = 'waiting'
          AND f.workspace_id = $2`,
      // The workspace is in the key as well as the predicate: the key makes two
      // workspaces' waits distinct, the predicate keeps the scan off the other's rows.
      [`${String(scope.workspaceId)}:${event.collection}:${event.recordId}:%`, scope.workspaceId],
    );

    if (candidates.rows.length === 0) return 0;

    let resumed = 0;

    for (const row of candidates.rows) {
      const field = row.payload?.field;
      if (!field) continue;

      // Only re-read once per distinct wait; cheap and always current.
      const record = await this.options.recordEngine.getRecord(
        scope,
        event.collection,
        event.recordId,
      );
      const actual = record.fields[field];
      const expected = row.payload?.equals;

      if (!valuesMatch(actual, expected)) continue;

      await this.options.connections.query(
        scope.runtime,
        `UPDATE core.workflow_waits
            SET status = 'resolved', resolved_at = now()
          WHERE id = $1 AND status = 'waiting'`,
        [row.id],
      );

      await this.resumeRun(
        scope,
        Number(row.workflow_run_id),
        { matched: true, field, value: actual },
        actor,
      );
      resumed += 1;
    }

    return resumed;
  }

  /** The key a wait row was registered under, for callers that need to match it. */
  static waitKeyFor = waitKey;

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async getRun(scope: WorkspaceScope, runId: number): Promise<WorkflowRunRecord> {
    const result = await this.options.connections.query<RawRun>(
      scope.runtime,
      // The predicate rather than a check afterwards: `get_workflow_run` reaches this
      // by numeric run id, so a run in another workspace must be `NotFoundError` before
      // a single field of it is read.
      `${RUN_SELECT} WHERE r.id = $1 AND w.workspace_id = $2`,
      [runId, scope.workspaceId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError(`No such workflow run: ${String(runId)}`);
    return toRun(row);
  }

  async listRuns(
    scope: WorkspaceScope,
    options: { workflowKey?: string; limit?: number } = {},
  ): Promise<WorkflowRunRecord[]> {
    const limit = Math.min(options.limit ?? 50, 200);

    const result = await this.options.connections.query<RawRun>(
      scope.runtime,
      `${RUN_SELECT}
        WHERE w.workspace_id = $3
          AND ($1::text IS NULL OR w.key = $1)
        ORDER BY r.started_at DESC
        LIMIT $2`,
      [options.workflowKey ?? null, limit, scope.workspaceId],
    );

    return result.rows.map(toRun);
  }

  private async setStatus(
    scope: WorkspaceScope,
    runId: number,
    status: WorkflowRunStatus,
    error: string | null,
    output: unknown,
  ): Promise<void> {
    await this.options.connections.query(
      scope.runtime,
      `UPDATE core.workflow_runs
          SET status = $2,
              error = $3,
              output = COALESCE($4::jsonb, output),
              finished_at = CASE WHEN $2 IN ('succeeded','failed','cancelled')
                                 THEN now() ELSE NULL END
        WHERE id = $1`,
      [runId, status, error, output === null ? null : JSON.stringify(output)],
    );
  }
}

// ---------------------------------------------------------------------------

const RUN_SELECT = `
  SELECT r.id::text AS id, r.workflow_id::text AS workflow_id, w.key AS workflow_key,
         r.workflow_version, r.thread_id, r.status, r.trigger_type, r.input, r.output,
         r.error, r.started_at, r.finished_at
    FROM core.workflow_runs r
    JOIN core.workflows w ON w.id = r.workflow_id
`;

interface RawRun {
  id: string;
  workflow_id: string;
  workflow_key: string;
  workflow_version: number;
  thread_id: string;
  status: string;
  trigger_type: string | null;
  input: unknown;
  output: unknown;
  error: string | null;
  started_at: Date | string;
  finished_at: Date | string | null;
}

function toRun(row: RawRun): WorkflowRunRecord {
  return {
    id: Number(row.id),
    workflowId: Number(row.workflow_id),
    workflowKey: row.workflow_key,
    workflowVersion: row.workflow_version,
    threadId: row.thread_id,
    status: row.status as WorkflowRunStatus,
    triggerType: row.trigger_type,
    input: row.input,
    output: row.output,
    error: row.error,
    startedAt: iso(row.started_at),
    finishedAt: row.finished_at === null ? null : iso(row.finished_at),
  };
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * Pulls the pending interrupt out of a parked run.
 *
 * Read from the returned state first and the snapshot second: both carry it, and having
 * two sources means a LangGraph release that stops populating one does not silently
 * leave every parked run labelled "unknown".
 */
function interruptOf(
  result: Record<string, unknown>,
  snapshot: { tasks?: readonly { interrupts?: readonly { value?: unknown }[] }[] },
): InterruptValue | undefined {
  const fromResult = result.__interrupt__;
  if (Array.isArray(fromResult) && fromResult.length > 0) {
    const value = (fromResult[0] as { value?: unknown }).value;
    if (value && typeof value === 'object') return value as InterruptValue;
  }

  for (const task of snapshot.tasks ?? []) {
    for (const pending of task.interrupts ?? []) {
      if (pending.value && typeof pending.value === 'object') {
        return pending.value as InterruptValue;
      }
    }
  }

  return undefined;
}

/** Wait conditions compare across the JSON boundary, same rules as `refs.ts`. */
function valuesMatch(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (actual === null || actual === undefined || expected === null || expected === undefined) {
    return false;
  }
  return String(actual) === String(expected);
}
