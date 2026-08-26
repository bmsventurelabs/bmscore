/**
 * WorkflowNodeRegistry (plan.md §33, lines 1368-1412).
 *
 * One builder per step type in §31. Every builder produces a LangGraph node function
 * that calls a *normal domain service* — `RecordEngine`, an `AgentRunner`, the approval
 * and wait tables. Line 1411 is explicit: do not duplicate RecordEngine logic inside
 * LangGraph. Nothing here builds SQL for a `data.*` table, and nothing here can: the
 * only door to record data is the same `RecordEngine` the browser and agents use, so a
 * workflow inherits its validation, its audit trail and its outbox events for free.
 *
 * The interrupting nodes — `approval.request` and `wait.record` — carry the one subtlety
 * in this file. plan.md line 1457: **anything before `interrupt()` must be safe to
 * repeat**, because resuming reruns the node from its beginning. Both therefore write
 * their row with `ON CONFLICT (workflow_run_id, step_id) DO NOTHING` (migration 0005),
 * so a resumed node finds its own row rather than creating a second one.
 */
import { interrupt } from '@langchain/langgraph';
import type { Logger } from '@bmscore/shared';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import { ListQuerySchema, type Actor, type RecordEngine } from '@bmscore/records';
import type { WorkflowStep } from './definition.js';
import { evaluateCondition } from './refs.js';
import { resolveValue, resolveValues, type ResolutionScope } from './refs.js';
import type { WorkflowStateType } from './state.js';
import type { AgentRunner, ApprovalDecision } from './types.js';

export interface WorkflowNodeContext {
  scope: WorkspaceScope;
  runId: number;
  connections: TenantConnectionManager;
  recordEngine: RecordEngine;
  /** Absent when the deployment has no agent runtime wired in; `agent.run` then fails. */
  agents?: AgentRunner;
  /** Starts a child workflow for `workflow.start`. Supplied by WorkflowRunner. */
  startChildWorkflow?: (workflowKey: string, input: Record<string, unknown>) => Promise<number>;
  actor: Actor;
  requestId?: string;
  logger?: Logger;
}

export type WorkflowNode = (state: WorkflowStateType) => Promise<Partial<WorkflowStateType>>;

const scopeOf = (state: WorkflowStateType): ResolutionScope => ({
  trigger: state.trigger,
  results: state.results,
});

/** Marks the step done and records its output under its own id. */
const output = (step: WorkflowStep, value: unknown): Partial<WorkflowStateType> => ({
  results: { [step.id]: value },
  completed: [step.id],
});

export function buildNode(step: WorkflowStep, context: WorkflowNodeContext): WorkflowNode {
  switch (step.type) {
    case 'record.find':
      return async () => {
        const page = await context.recordEngine.listRecords(
          context.scope,
          step.collection,
          ListQuerySchema.parse({ filters: step.filters, limit: step.limit }),
        );
        return output(step, { records: page.records, count: page.records.length });
      };

    case 'record.create':
      return async (state) => {
        const record = await context.recordEngine.createRecord(
          context.scope,
          step.collection,
          resolveValues(step.values, scopeOf(state)),
          { actor: context.actor, requestId: context.requestId },
        );
        return output(step, record);
      };

    case 'record.update':
      return async (state) => {
        const scope = scopeOf(state);
        const recordId = requireId(resolveValue(step.record_id, scope), step.id);
        const record = await context.recordEngine.updateRecord(
          context.scope,
          step.collection,
          recordId,
          resolveValues(step.values, scope),
          { actor: context.actor, requestId: context.requestId },
        );
        return output(step, record);
      };

    case 'agent.run':
      return async (state) => {
        if (!context.agents) {
          throw new Error(
            `Step "${step.id}" runs an agent, but this process has no agent runtime configured.`,
          );
        }

        const message = String(resolveValue(step.message, scopeOf(state)) ?? '');

        // One thread per run and step, so a workflow that runs the same agent twice
        // keeps the two conversations apart — and so a resumed run reuses the thread it
        // already had rather than starting a fresh one.
        const result = await context.agents.run(
          {
            scope: context.scope,
            agentKey: step.agent_key,
            threadId: `workflow:${String(context.runId)}:${step.id}`,
            actor: context.actor,
            workflowRunId: context.runId,
            ...(context.requestId ? { requestId: context.requestId } : {}),
          },
          message,
        );

        return output(step, {
          text: result.text,
          agent_run_id: result.runId,
          usage: result.usage,
        });
      };

    case 'condition':
      // A condition decides an edge, not a value. The routing happens in the compiler's
      // conditional edge; the node exists so the decision is visible in the run detail.
      return async (state) => {
        const matched = evaluateCondition(step.when, scopeOf(state));
        return output(step, { matched });
      };

    case 'approval.request':
      return async (state) => {
        const scope = scopeOf(state);
        const title = String(resolveValue(step.title, scope) ?? 'Approval required');
        const description =
          step.description === undefined
            ? null
            : String(resolveValue(step.description, scope) ?? '');

        // Safe to repeat: this is the statement that reruns on every resume.
        await context.connections.query(
          context.scope.runtime,
          `INSERT INTO core.approvals
             (workspace_id, workflow_run_id, step_id, title, description, status,
              requested_by, payload)
           VALUES ($7, $1, $2, $3, $4, 'pending', $5, $6::jsonb)
           ON CONFLICT (workflow_run_id, step_id) WHERE workflow_run_id IS NOT NULL
           DO NOTHING`,
          [
            context.runId,
            step.id,
            title,
            description,
            context.actor.id,
            JSON.stringify({ step_id: step.id }),
            context.scope.workspaceId,
          ],
        );

        // Execution stops here until a human decides. The checkpoint is already durable,
        // so the worker may be replaced in the meantime (plan.md lines 1437-1451).
        const decision = interrupt({
          kind: 'approval',
          stepId: step.id,
          title,
          description,
        }) as ApprovalDecision;

        return output(step, decision);
      };

    case 'wait.record':
      return async (state) => {
        const scope = scopeOf(state);
        const recordId = requireId(resolveValue(step.record_id, scope), step.id);
        const expected = resolveValue(step.equals, scope);

        // The wait row *is* the durable state: no process stays in memory while a
        // workflow waits (plan.md lines 1497-1509). Safe to repeat, as above.
        await context.connections.query(
          context.scope.runtime,
          `INSERT INTO core.workflow_waits
             (workflow_run_id, step_id, wait_type, wait_key, status, payload)
           VALUES ($1, $2, 'record', $3, 'waiting', $4::jsonb)
           ON CONFLICT (workflow_run_id, step_id) DO NOTHING`,
          [
            context.runId,
            step.id,
            waitKey(context.scope.workspaceId, step.collection, recordId, step.field),
            JSON.stringify({ equals: expected, field: step.field }),
          ],
        );

        const signal = interrupt({
          kind: 'wait',
          stepId: step.id,
          collection: step.collection,
          recordId,
          field: step.field,
        });

        return output(step, signal);
      };

    case 'workflow.start':
      return async (state) => {
        if (!context.startChildWorkflow) {
          throw new Error(
            `Step "${step.id}" starts a workflow, but no runner was supplied to do it.`,
          );
        }

        const input = step.input ? resolveValues(step.input, scopeOf(state)) : {};
        // Started, not awaited: plan.md §31 never asks a parent to block on a child, and
        // waiting would put a long-running process back in memory — the thing §36 exists
        // to avoid.
        const childRunId = await context.startChildWorkflow(step.workflow_key, input);
        return output(step, { workflow_run_id: childRunId });
      };
  }
}

/** The key a `record.updated` event is matched against to wake a wait. */
/**
 * The durable identity of one record wait.
 *
 * Prefixed with the workspace. Collection keys are unique *per workspace* rather than per
 * tenant, and record ids are per-table `BIGSERIAL`s — so `collection:recordId` was only
 * ever unique because keys were tenant-wide. Without the prefix, Sales `work_orders#5`
 * and Operations `work_orders#5` would resolve to one another's waits, and
 * `evaluateWaits` matches on a LIKE over exactly this string.
 */
export function waitKey(
  workspaceId: number,
  collection: string,
  recordId: string,
  field: string,
): string {
  return `${String(workspaceId)}:${collection}:${recordId}:${field}`;
}

function requireId(value: unknown, stepId: string): string {
  const id = value === null || value === undefined ? '' : String(value);
  if (!/^\d+$/.test(id)) {
    throw new Error(`Step "${stepId}" needs a record id, but resolved "${id}".`);
  }
  return id;
}
