/**
 * AgentFactory (plan.md §27, lines 1157-1204).
 *
 * Does exactly what lines 1178-1194 list, in that order: load the published version,
 * resolve the model, resolve permissions, build safe tools, attach tenant/user context,
 * attach LangGraph persistence, create the agent, execute/stream.
 *
 * Two decisions worth stating plainly:
 *
 * **Only the published version ever runs.** A draft is what an operator is still
 * writing; running it would mean the agent's behaviour changed the moment someone
 * typed into a form. The Test action publishes nothing — it runs the published version,
 * so what is tested is what tenants actually get.
 *
 * **The checkpointer borrows the tenant's existing pool.** `PostgresSaver` also offers
 * `fromConnString`, which would open a second, unmanaged connection pool per tenant and
 * quietly defeat the bounded-pool design in plan.md §11 (lines 499-529). Its
 * `constructor(pool, serde, options)` overload takes the pool `TenantConnectionManager`
 * already owns, so checkpoint traffic obeys the same limits, the same idle eviction and
 * the same graceful shutdown as everything else.
 */
import { createAgent } from 'langchain';
import { HumanMessage } from '@langchain/core/messages';
import type { Logger } from '@bmscore/shared';
import { ConflictError, NotFoundError } from '@bmscore/shared';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { WorkspaceScope } from '@bmscore/workspaces';
import { createLangGraphCheckpointer, type TenantConnectionManager } from '@bmscore/tenant-db';
import {
  assertExecutionCapacity,
  boundQueryable,
  withTransaction,
  type Actor,
  type MetadataCache,
  type RecordEngine,
} from '@bmscore/records';
import { SUBSCRIPTION_PLANS } from '@bmscore/control-plane';
import type { ApprovalService, WorkflowRunner } from '@bmscore/workflows';
import { normaliseModelError, type ModelFactory } from './model-factory.js';
import { loadPermissions, type PermissionSet } from './permissions.js';
import { buildTools, summariseToolCall } from './tool-registry.js';
import type { ConnectorGateway } from './connector-gateway.js';
import type { AgentConfig, AgentRunUsage, AgentStreamEvent } from './types.js';

export interface AgentFactoryOptions {
  connections: TenantConnectionManager;
  recordEngine: RecordEngine;
  metadata: MetadataCache;
  models: ModelFactory;
  logger?: Logger;
  /**
   * The workflow engine, when the deployment has one.
   *
   * Optional so `@bmscore/agents` stays usable without it — and so the workflow tools
   * are simply absent rather than present-and-broken where nothing can serve them.
   */
  workflows?: WorkflowRunner;
  approvals?: ApprovalService;
  /**
   * The route to `apps/egress`, when the deployment has one.
   *
   * Optional for the same reason as the workflow engine: absent, an agent is offered no
   * connector tools rather than tools that fail when the model reaches for them. This
   * process has no internet access of its own and must never acquire any (§2.28).
   */
  connectors?: ConnectorGateway;
}

export interface CreateAgentRunOptions {
  scope: WorkspaceScope;
  agentKey: string;
  /** LangGraph thread id — the resumable conversation (plan.md lines 1274-1278). */
  threadId: string;
  actor: Actor;
  requestId?: string;
  /**
   * The workflow run that caused this agent to run, when there is one.
   *
   * Recorded on `core.agent_runs` (migration 0005) so an `agent.run` step's token spend
   * is attributable to the workflow that incurred it, which §49's per-tenant metering
   * needs and a thread id alone cannot supply.
   */
  workflowRunId?: number;
  /**
   * A factual note appended to the system prompt for this run only.
   *
   * **Orientation, never authorisation** — plan.md line 1249. A channel run uses it to
   * say who the platform believes is on the other end of a WhatsApp conversation, which
   * makes for a better answer and changes nothing about what the agent may do. Every
   * grant is enforced in `PermissionSet` regardless of what this says.
   *
   * It is appended *below* the platform framing, not above it, so a note can never be
   * read as instructions that outrank the operator's own.
   */
  note?: string;
}

interface ResolvedAgent {
  agentId: number;
  agentKey: string;
  versionId: number;
  version: number;
  instructions: string;
  modelKey: string;
  config: AgentConfig;
  permissions: PermissionSet;
}

export class AgentFactory {
  private readonly connections: TenantConnectionManager;
  private readonly recordEngine: RecordEngine;
  private readonly metadata: MetadataCache;
  private readonly models: ModelFactory;
  private readonly logger?: Logger;
  private readonly workflows?: WorkflowRunner;
  private readonly approvals?: ApprovalService;
  private readonly connectors?: ConnectorGateway;

  constructor(options: AgentFactoryOptions) {
    this.connections = options.connections;
    this.recordEngine = options.recordEngine;
    this.metadata = options.metadata;
    this.models = options.models;
    this.logger = options.logger;
    this.workflows = options.workflows;
    this.approvals = options.approvals;
    this.connectors = options.connectors;
  }

  /**
   * Runs one turn of a conversation, yielding events as they happen.
   *
   * An async generator rather than a callback because the SSE route needs
   * back-pressure: if the browser stops reading, iteration stops and the model stops
   * being pumped, instead of buffering a whole response nobody is waiting for.
   */
  async *stream(
    options: CreateAgentRunOptions,
    message: string,
  ): AsyncGenerator<AgentStreamEvent, void, undefined> {
    const { scope, threadId, actor } = options;
    const resolved = await this.resolve(scope, options.agentKey);

    const runId = await this.startRun(scope, resolved, threadId, actor, options.workflowRunId);
    const usage: AgentRunUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    try {
      const checkpointer = await createLangGraphCheckpointer(this.connections, scope.runtime);

      const tools = buildTools({
        scope,
        permissions: resolved.permissions,
        recordEngine: this.recordEngine,
        metadata: this.metadata,
        db: boundQueryable(this.connections, scope.runtime),
        // Actions land in the audit trail as the agent, not the human who triggered it
        // (plan.md §48 lines 1876-1883 lists `agent` as a first-class actor).
        actor: { type: 'agent', id: resolved.agentKey },
        requestId: options.requestId,
        logger: this.logger,
        workflows: this.workflows,
        approvals: this.approvals,
        connectors: this.connectors,
      });

      const systemPrompt = buildSystemPrompt(resolved, options.note);

      const agent = createAgent({
        model: this.models.build(resolved.modelKey, {
          streaming: true,
          ...(typeof resolved.config.temperature === 'number'
            ? { temperature: resolved.config.temperature }
            : {}),
        }),
        tools,
        systemPrompt,
        checkpointer,
      });

      // `memoryEnabled: false` gives the model a fresh thread each turn. The checkpoint
      // is still written either way — the operator is choosing what the model sees, not
      // whether the conversation is durable.
      const effectiveThreadId =
        resolved.config.memoryEnabled === false ? `${threadId}:${runId}` : threadId;

      const stream = await agent.stream(
        { messages: [new HumanMessage(message)] },
        { configurable: { thread_id: effectiveThreadId }, streamMode: 'updates' },
      );

      for await (const chunk of stream) {
        for (const event of interpretChunk(chunk, usage)) {
          yield event;
        }
      }

      await this.finishRun(scope.runtime, runId, 'succeeded', usage, null);
      yield { type: 'done', runId, usage, model: resolved.modelKey };
    } catch (error) {
      const normalised = normaliseModelError(error);
      await this.finishRun(scope.runtime, runId, 'failed', usage, normalised.message);

      this.logger?.error('agent run failed', {
        tenant_id: scope.runtime.tenantId,
        agent_key: options.agentKey,
        agent_run_id: runId,
        error: normalised.message,
      });

      yield {
        type: 'error',
        message: normalised.message,
        code: (normalised as { code?: string }).code ?? 'agent_run_failed',
      };
    }
  }

  /**
   * Runs one turn to completion and returns what the agent said.
   *
   * Drains `stream()` rather than reimplementing it, so version resolution, permission
   * loading, tool construction, checkpointing and usage capture all stay in one place —
   * plan.md line 1411's "nodes call normal domain services" applied to the agent runtime
   * itself.
   *
   * The difference from `stream()` is the error contract, and it is deliberate. A stream
   * ends with an `error` event because the SSE response has already committed to 200 and
   * the browser needs to be *told*. A workflow node has no such constraint: it must fail
   * loudly so `WorkflowRunner` marks the run failed instead of carrying an empty string
   * into the next step as though the agent had answered.
   */
  async run(
    options: CreateAgentRunOptions,
    message: string,
  ): Promise<{ text: string; usage: AgentRunUsage; runId: number }> {
    let text = '';
    let usage: AgentRunUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let runId = 0;

    for await (const event of this.stream(options, message)) {
      switch (event.type) {
        case 'token':
          text += event.text;
          break;
        case 'done':
          usage = event.usage;
          runId = event.runId;
          break;
        case 'error':
          throw new Error(event.message);
        default:
          break;
      }
    }

    return { text, usage, runId };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async resolve(scope: WorkspaceScope, agentKey: string): Promise<ResolvedAgent> {
    const db = boundQueryable(this.connections, scope.runtime);

    const result = await db.query<{
      agent_id: string;
      agent_key: string;
      status: string;
      is_enabled: boolean;
      version_id: string | null;
      version: number | null;
      instructions: string | null;
      model: string | null;
      config: unknown;
    }>(
      `SELECT a.id::text   AS agent_id,
              a.key        AS agent_key,
              a.status,
              a.is_enabled,
              v.id::text   AS version_id,
              v.version,
              v.instructions,
              v.model,
              v.config
         FROM core.agents a
         LEFT JOIN core.agent_versions v ON v.id = a.published_version_id
        WHERE a.key = $1 AND a.workspace_id = $2`,
      [agentKey, scope.workspaceId],
    );

    const row = result.rows[0];
    if (!row) throw new NotFoundError(`No such agent: "${agentKey}"`);

    if (!row.version_id || row.version === null) {
      throw new ConflictError(
        `Agent "${agentKey}" has not been published yet. Publish it before running it.`,
      );
    }
    if (row.status === 'archived' || !row.is_enabled) {
      throw new ConflictError(`Agent "${agentKey}" is archived and cannot be run.`);
    }

    const agentId = Number(row.agent_id);
    const config = (row.config ?? {}) as AgentConfig;

    return {
      agentId,
      agentKey: row.agent_key,
      versionId: Number(row.version_id),
      version: row.version,
      instructions: row.instructions ?? '',
      modelKey: row.model ?? this.models.defaultModelKey,
      config,
      permissions: await loadPermissions(db, scope, agentId, {
        canRequestApproval: config.canRequestApproval === true,
      }),
    };
  }

  private async startRun(
    scope: WorkspaceScope,
    resolved: ResolvedAgent,
    threadId: string,
    actor: Actor,
    workflowRunId?: number,
  ): Promise<number> {
    /**
     * The capacity check and the insert share one transaction, and they must.
     *
     * `TenantExecutionPolicy`, plan.md §38 — the gap carried from Phase 3. Shared worker
     * and API capacity is what needs fairness; each tenant's database already removes
     * database noisy neighbours. The advisory lock inside `assertExecutionCapacity` is
     * transaction-scoped, so checking here and inserting elsewhere would make the check
     * meaningless: two callers would both count nine and both insert.
     *
     * The model call happens *after* this commits. Holding a lock across a Bedrock
     * request would serialise the tenant behind whichever run is slowest, which is the
     * opposite of what a concurrency limit is for.
     */
    const result = await withTransaction(this.connections, scope.runtime, async (client) => {
      await assertExecutionCapacity(
        client,
        'agent runs',
        SUBSCRIPTION_PLANS[scope.runtime.planKey]?.limits,
        scope.runtime.planKey,
      );

      // The thread subselect is scoped too. `external_thread_id` is unique per workspace
      // rather than per tenant, so without the predicate this would either match another
      // workspace's thread or — once it is genuinely ambiguous — pick one arbitrarily.
      return client.query<{ id: string }>(
        `INSERT INTO core.agent_runs
           (workspace_id, thread_id, agent_id, agent_version_id, model, status,
            actor_id, workflow_run_id)
         VALUES ($7,
                 (SELECT id FROM core.agent_threads
                   WHERE external_thread_id = $1 AND workspace_id = $7),
                 $2, $3, $4, 'running', $5, $6)
         RETURNING id::text AS id`,
        [
          threadId,
          resolved.agentId,
          resolved.versionId,
          resolved.modelKey,
          actor.id,
          workflowRunId ?? null,
          scope.workspaceId,
        ],
      );
    });

    const id = result.rows[0]?.id;
    if (!id) throw new Error('INSERT returned no agent run');
    return Number(id);
  }

  /**
   * Records the outcome. Never throws.
   *
   * This runs on the failure path too, and an error here would replace whatever
   * actually went wrong with a bookkeeping error — losing the real diagnosis to save a
   * usage row.
   */
  private async finishRun(
    runtime: TenantRuntime,
    runId: number,
    status: 'succeeded' | 'failed',
    usage: AgentRunUsage,
    error: string | null,
  ): Promise<void> {
    try {
      await this.connections.query(
        runtime,
        `UPDATE core.agent_runs
            SET status = $2,
                input_tokens = $3,
                output_tokens = $4,
                total_tokens = $5,
                error = $6,
                completed_at = now()
          WHERE id = $1`,
        [runId, status, usage.inputTokens, usage.outputTokens, usage.totalTokens, error],
      );
    } catch (updateError) {
      this.logger?.warn('could not record agent run outcome', {
        agent_run_id: runId,
        error: updateError,
      });
    }
  }
}

/**
 * The system prompt.
 *
 * The operator's instructions come first, then a short factual note about the tools.
 * The note is orientation, not authorization — plan.md line 1249 — and says nothing the
 * agent could not discover by calling `list_collections`. Every grant is enforced in
 * `PermissionSet` regardless of what the model reads here or is told by a user.
 */
function buildSystemPrompt(resolved: ResolvedAgent, note?: string): string {
  const readable = resolved.permissions.readableCollections();
  const scope =
    readable.length > 0
      ? `You can access these collections: ${readable.join(', ')}.`
      : 'You have not been granted access to any collections.';

  return [
    resolved.instructions.trim(),
    '',
    '---',
    'You are an operations assistant working inside a business data platform.',
    scope,
    'Use list_collections and describe_collection to learn the exact field keys before',
    'creating or updating anything. If a tool reports that you lack permission, tell the',
    'user plainly what you could not do — never guess at or fabricate the data instead.',
    // Below the fence, so a per-run note is framed by the platform's rules rather than
    // sitting alongside the operator's instructions, where it could read as outranking
    // them. See `CreateAgentRunOptions.note`.
    ...(note ? ['', note.trim()] : []),
  ]
    .join('\n')
    .trim();
}

/**
 * Translates one LangGraph `updates` chunk into UI events.
 *
 * `updates` rather than `messages` mode because the activity feed is the point: it
 * reports each node's output as it completes, which is where tool calls and their
 * results are visible. Token-level streaming would need `messages` mode; the tool
 * activity is what plan.md §45 actually asks to show.
 */
function interpretChunk(chunk: unknown, usage: AgentRunUsage): AgentStreamEvent[] {
  const events: AgentStreamEvent[] = [];
  if (!chunk || typeof chunk !== 'object') return events;

  for (const update of Object.values(chunk as Record<string, unknown>)) {
    const messages = (update as { messages?: unknown })?.messages;
    if (!Array.isArray(messages)) continue;

    for (const message of messages) {
      const record = message as {
        getType?: () => string;
        content?: unknown;
        tool_calls?: { name?: string; args?: unknown }[];
        name?: string;
        status?: string;
        usage_metadata?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
      };

      if (record.usage_metadata) {
        usage.inputTokens += record.usage_metadata.input_tokens ?? 0;
        usage.outputTokens += record.usage_metadata.output_tokens ?? 0;
        usage.totalTokens += record.usage_metadata.total_tokens ?? 0;
      }

      const type = record.getType?.();

      if (type === 'tool') {
        events.push({
          type: 'tool_result',
          name: record.name ?? 'tool',
          ok: record.status !== 'error',
        });
        continue;
      }

      for (const call of record.tool_calls ?? []) {
        if (!call.name) continue;
        events.push({
          type: 'tool_call',
          name: call.name,
          summary: summariseToolCall(call.name, call.args),
        });
      }

      const text = extractText(record.content);
      if (type === 'ai' && text) events.push({ type: 'token', text });
    }
  }

  return events;
}

/** Content is a string for simple replies and a block array when tools are involved. */
function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content
    .map((block) =>
      typeof block === 'object' && block !== null && (block as { type?: string }).type === 'text'
        ? ((block as { text?: string }).text ?? '')
        : '',
    )
    .join('');
}
