/**
 * Agent domain types (plan.md §25, lines 1053-1119).
 *
 * Zod schemas validate the shapes an API caller may send. The stored `agent_type` is
 * kept at `standard`: line 1110 fixes it for the MVP and lines 1113-1119 reserve `deep`
 * for later without implementing it.
 */
import { z } from 'zod';

/** plan.md lines 1099-1106. */
export const AGENT_STATUSES = ['draft', 'published', 'archived'] as const;
export const AgentStatusSchema = z.enum(AGENT_STATUSES);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AGENT_TYPES = ['standard'] as const;
export const AgentTypeSchema = z.enum(AGENT_TYPES);
export type AgentType = z.infer<typeof AgentTypeSchema>;

export interface AgentVersion {
  id: number;
  agentId: number;
  version: number;
  instructions: string;
  model: string;
  config: AgentConfig;
  createdBy: string | null;
  createdAt: string;
}

export interface AgentConfig {
  /** Whether the thread's checkpointed history is replayed into each run. */
  memoryEnabled?: boolean;
  /**
   * Whether the agent may raise a human approval (plan.md §28 line 1233).
   *
   * A config flag rather than a grant row: asking a person to decide creates no data
   * and escalates nothing. See `permissions.ts` for why starting a workflow is treated
   * differently.
   */
  canRequestApproval?: boolean;
  temperature?: number;
  [key: string]: unknown;
}

export interface AgentSummary {
  id: number;
  key: string;
  name: string;
  description: string | null;
  status: AgentStatus;
  agentType: AgentType;
  /** Version number currently published, or null while the agent is still a draft. */
  publishedVersion: number | null;
  /** Highest version number that exists, published or not. */
  latestVersion: number | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Everything about one agent, including **all three** permission axes.
 *
 * `workflows` was missing until Stage 14, and its absence was the visible half of a real
 * defect: `core.agent_workflow_permissions` had a writer (`setWorkflowPermissions`), a
 * reader (`loadPermissions`) and an exported schema, but no route and no field here — so
 * the only thing that could grant a workflow was the template installer, and a grant it
 * made could not be seen or revoked through the product. A grant nobody can look at is
 * not a grant, it is a hole.
 *
 * `connectors` is new in Stage 14 and ships with its route from the first commit, for
 * exactly that reason.
 */
export interface AgentDetail extends AgentSummary {
  draft: AgentVersion | null;
  published: AgentVersion | null;
  permissions: AgentCollectionPermission[];
  workflows: AgentWorkflowPermission[];
  connectors: AgentConnectorPermission[];
}

export interface AgentCollectionPermission {
  collectionId: number;
  collectionKey: string;
  collectionName: string;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
}

export interface AgentWorkflowPermission {
  workflowId: number;
  workflowKey: string;
  workflowName: string;
  canStart: boolean;
}

/**
 * One granted connector operation.
 *
 * The grain is the operation, not the connector — see migration 0010. `action` is stored
 * on the row rather than derived from the descriptor so that the record says what was
 * approved when it was approved.
 */
export interface AgentConnectorPermission {
  connectorKey: string;
  operationKey: string;
  action: 'read' | 'write';
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export const AgentConfigSchema = z
  .object({
    memoryEnabled: z.boolean().optional(),
    canRequestApproval: z.boolean().optional(),
    temperature: z.number().min(0).max(1).optional(),
  })
  .catchall(z.unknown());

export const CreateAgentSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).nullish(),
    instructions: z.string().trim().max(20_000).default(''),
    model: z.string().trim().min(1).max(100).nullish(),
    config: AgentConfigSchema.default({}),
  })
  .strict();
export type CreateAgentInput = z.infer<typeof CreateAgentSchema>;

/**
 * Editing an agent always writes the *draft*, never a published version.
 *
 * plan.md §25 versions agents so a published agent keeps behaving the same while it is
 * being edited. Mutating a published version in place would break that, so
 * `updateAgent` creates or replaces the draft and `publishAgent` is what makes it live.
 */
export const UpdateAgentSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).nullish(),
    instructions: z.string().trim().max(20_000).optional(),
    model: z.string().trim().min(1).max(100).optional(),
    config: AgentConfigSchema.optional(),
  })
  .strict();
export type UpdateAgentInput = z.infer<typeof UpdateAgentSchema>;

export const PermissionGrantSchema = z
  .object({
    collection: z.string().min(1),
    read: z.boolean().default(false),
    create: z.boolean().default(false),
    update: z.boolean().default(false),
    delete: z.boolean().default(false),
  })
  .strict();
export type PermissionGrantInput = z.infer<typeof PermissionGrantSchema>;

export const SetPermissionsSchema = z
  .object({
    grants: z.array(PermissionGrantSchema).max(200),
  })
  .strict();
export type SetPermissionsInput = z.infer<typeof SetPermissionsSchema>;

/**
 * The second grant axis (migration 0005, plan.md Appendix D4.1). A workflow writes
 * wherever its own steps reach, so "may this agent start that workflow" cannot be
 * expressed as a collection grant and needs its own table.
 */
export const WorkflowPermissionGrantSchema = z
  .object({
    workflow: z.string().min(1),
    start: z.boolean().default(false),
  })
  .strict();
export type WorkflowPermissionGrantInput = z.infer<typeof WorkflowPermissionGrantSchema>;

export const SetWorkflowPermissionsSchema = z
  .object({
    grants: z.array(WorkflowPermissionGrantSchema).max(200),
  })
  .strict();
export type SetWorkflowPermissionsInput = z.infer<typeof SetWorkflowPermissionsSchema>;

/**
 * One connector operation an agent may perform (§2.28, migration 0010).
 *
 * A pair rather than a connector plus a list of booleans, because the permission grid is
 * a list of operations and a connector's operations are not a fixed set — a new one added
 * to an adapter must start ungranted rather than inheriting a connector-level grant.
 *
 * `allow` mirrors `start` on the workflow schema: a `false` row is a revocation, which
 * matters because the grid always posts its complete state.
 */
export const ConnectorPermissionGrantSchema = z
  .object({
    connector: z.string().min(1).max(64),
    operation: z.string().min(1).max(64),
    allow: z.boolean().default(false),
  })
  .strict();
export type ConnectorPermissionGrantInput = z.infer<typeof ConnectorPermissionGrantSchema>;

export const SetConnectorPermissionsSchema = z
  .object({
    grants: z.array(ConnectorPermissionGrantSchema).max(500),
  })
  .strict();
export type SetConnectorPermissionsInput = z.infer<typeof SetConnectorPermissionsSchema>;

// ---------------------------------------------------------------------------
// Threads and runs
// ---------------------------------------------------------------------------

export interface AgentThread {
  id: number;
  agentId: number;
  /** The LangGraph `thread_id` used to resume state (plan.md lines 1274-1278). */
  threadId: string;
  title: string | null;
  createdBy: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export const CreateThreadSchema = z
  .object({
    title: z.string().trim().max(200).nullish(),
  })
  .strict();
export type CreateThreadInput = z.infer<typeof CreateThreadSchema>;

export const SendMessageSchema = z
  .object({
    message: z.string().trim().min(1).max(20_000),
  })
  .strict();
export type SendMessageInput = z.infer<typeof SendMessageSchema>;

/** Per-run usage, stored in `core.agent_runs` (plan.md lines 1037-1045). */
export interface AgentRunUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export type AgentRunStatus = 'running' | 'succeeded' | 'failed';

// ---------------------------------------------------------------------------
// Streaming events
// ---------------------------------------------------------------------------

/**
 * What the SSE endpoint emits.
 *
 * `tool_call` carries a rendered summary, never the raw arguments, and there is no
 * event type for model reasoning at all — plan.md line 1785 forbids exposing
 * chain-of-thought, and the safest way to honour that is to have no channel for it.
 */
export type AgentStreamEvent =
  | { type: 'token'; text: string }
  | { type: 'tool_call'; name: string; summary: string }
  | { type: 'tool_result'; name: string; ok: boolean }
  | { type: 'done'; runId: number; usage: AgentRunUsage; model: string }
  | { type: 'error'; message: string; code: string };
