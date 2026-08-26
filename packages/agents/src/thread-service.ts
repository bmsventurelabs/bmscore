/**
 * Agent threads (plan.md §29, lines 1253-1278).
 *
 * `core.agent_threads` stores identity and ownership only — who started the
 * conversation, against which agent, what to call it in a list. The conversation itself
 * lives in LangGraph's checkpoints, keyed by `external_thread_id`. Line 1273 is explicit
 * that LangGraph persistence is the resumable state; duplicating messages here would
 * create a second copy that drifts from the one that actually gets replayed.
 */
import { NotFoundError } from '@bmscore/shared';
import type { Logger } from '@bmscore/shared';
import { newId } from '@bmscore/shared';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import { boundQueryable, type Queryable } from '@bmscore/records';
import type { AgentThread, CreateThreadInput } from './types.js';

export interface ThreadServiceOptions {
  connections: TenantConnectionManager;
  logger?: Logger;
}

interface ThreadRow {
  id: string;
  agent_id: string;
  external_thread_id: string;
  title: string | null;
  created_by: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

const SELECT_THREADS = `
  SELECT t.id::text       AS id,
         t.agent_id::text AS agent_id,
         t.external_thread_id,
         t.title,
         t.created_by,
         t.status,
         t.created_at,
         t.updated_at
    FROM core.agent_threads t
    JOIN core.agents a ON a.id = t.agent_id
`;

export class ThreadService {
  private readonly connections: TenantConnectionManager;
  private readonly logger?: Logger;

  constructor(options: ThreadServiceOptions) {
    this.connections = options.connections;
    this.logger = options.logger;
  }

  private db(runtime: TenantRuntime): Queryable {
    return boundQueryable(this.connections, runtime);
  }

  /**
   * Threads belonging to one agent, for one user.
   *
   * Scoped to the caller deliberately. A thread is a conversation someone had, often
   * while testing wording or working through a real job; other members of the
   * organisation have no reason to read it, and §54's principle of least reach applies
   * inside a tenant as well as between tenants.
   */
  async listThreads(
    scope: WorkspaceScope,
    agentKey: string,
    userId: string,
  ): Promise<AgentThread[]> {
    const result = await this.db(scope.runtime).query<ThreadRow>(
      `${SELECT_THREADS}
        WHERE a.key = $1 AND t.created_by = $2 AND t.workspace_id = $3
        ORDER BY t.updated_at DESC LIMIT 100`,
      [agentKey, userId, scope.workspaceId],
    );
    return result.rows.map(toThread);
  }

  async createThread(
    scope: WorkspaceScope,
    agentKey: string,
    userId: string,
    input: CreateThreadInput,
  ): Promise<AgentThread> {
    // A ULID rather than the row's own id: it is generated before the insert, is not
    // guessable, and does not leak how many conversations a tenant has had.
    const externalThreadId = newId();

    const result = await this.db(scope.runtime).query<ThreadRow>(
      `INSERT INTO core.agent_threads
         (workspace_id, agent_id, external_thread_id, title, created_by)
       SELECT $5, id, $2, $3, $4 FROM core.agents WHERE key = $1 AND workspace_id = $5
       RETURNING id::text AS id, agent_id::text AS agent_id, external_thread_id,
                 title, created_by, status, created_at, updated_at`,
      [agentKey, externalThreadId, input.title ?? null, userId, scope.workspaceId],
    );

    const row = result.rows[0];
    // No row means the SELECT matched no agent — the INSERT itself cannot fail silently.
    if (!row) throw new NotFoundError(`No such agent: "${agentKey}"`);

    this.logger?.debug('agent thread created', {
      tenant_id: scope.runtime.tenantId,
      agent_key: agentKey,
    });
    return toThread(row);
  }

  /**
   * Resolves a thread the caller owns, or throws.
   *
   * The ownership check is the security boundary for the streaming route: a thread id
   * from the URL is never proof of anything, exactly as a browser-supplied organisation
   * id is not (plan.md line 328).
   *
   * The workspace predicate matters here more than anywhere else in this file. Thread
   * ids arrive from the *client*, so without it a id copied out of another workspace
   * would resolve on the strength of the agent key and the owner alone.
   */
  async requireOwnedThread(
    scope: WorkspaceScope,
    agentKey: string,
    threadId: string,
    userId: string,
  ): Promise<AgentThread> {
    const result = await this.db(scope.runtime).query<ThreadRow>(
      `${SELECT_THREADS}
        WHERE a.key = $1 AND t.external_thread_id = $2 AND t.created_by = $3
          AND t.workspace_id = $4`,
      [agentKey, threadId, userId, scope.workspaceId],
    );

    const row = result.rows[0];
    if (!row) throw new NotFoundError('No such conversation');
    return toThread(row);
  }

  /** Bumps `updated_at` so the thread list orders by recency, and titles it if unnamed. */
  async touchThread(
    scope: WorkspaceScope,
    threadId: string,
    firstMessage?: string,
  ): Promise<void> {
    const title = firstMessage ? firstMessage.slice(0, 120) : null;
    await this.db(scope.runtime).query(
      `UPDATE core.agent_threads
          SET updated_at = now(),
              title = COALESCE(title, $2)
        WHERE external_thread_id = $1 AND workspace_id = $3`,
      [threadId, title, scope.workspaceId],
    );
  }
}

function toThread(row: ThreadRow): AgentThread {
  return {
    id: Number(row.id),
    agentId: Number(row.agent_id),
    threadId: row.external_thread_id,
    title: row.title,
    createdBy: row.created_by,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
