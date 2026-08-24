/**
 * The seams between the workflow engine and the domain services its nodes call.
 *
 * `AgentRunner` is an interface rather than an import of `AgentFactory`, and that is
 * load-bearing: `@bmscore/agents` depends on *this* package, because plan.md §28 lines
 * 1223-1234 put `startWorkflow`, `getWorkflowRun` and `requestApproval` in the agent's
 * tool registry. Importing `AgentFactory` here to run an agent would close that loop
 * into a cycle. The composition root supplies the adapter instead, and `AgentFactory`
 * satisfies this shape structurally.
 */
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { Actor } from '@bmscore/records';

export interface AgentRunUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface AgentRunRequest {
  runtime: TenantRuntime;
  agentKey: string;
  threadId: string;
  actor: Actor;
  /** Attributes the run's token usage to the workflow that caused it (migration 0005). */
  workflowRunId?: number;
  requestId?: string;
}

export interface AgentRunResult {
  text: string;
  usage: AgentRunUsage;
  runId: number;
}

export interface AgentRunner {
  run(request: AgentRunRequest, message: string): Promise<AgentRunResult>;
}

export const WORKFLOW_RUN_STATUSES = [
  'running',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export type WorkflowRunStatus = (typeof WORKFLOW_RUN_STATUSES)[number];

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** What a human decision hands back to the interrupted approval node. */
export interface ApprovalDecision {
  status: 'approved' | 'rejected';
  decidedBy: string;
  note?: string;
}

export interface WorkflowRunRecord {
  id: number;
  workflowId: number;
  workflowKey: string;
  workflowVersion: number;
  threadId: string;
  status: WorkflowRunStatus;
  triggerType: string | null;
  input: unknown;
  output: unknown;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/** What the trigger hands the graph, reachable from a definition as `trigger.*`. */
export interface WorkflowTriggerPayload {
  type: string;
  collection?: string;
  record_id?: string;
  fields?: string[];
  actor?: { type: string; id: string };
  input?: Record<string, unknown>;
  scheduled_time?: string;
}
