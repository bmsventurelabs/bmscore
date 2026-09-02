/**
 * Agent definitions, versions and permission grants (plan.md §25-§26).
 *
 * The versioning rule that shapes this whole file: **editing writes a draft, publishing
 * makes it live.** A published agent keeps serving the exact instructions and model it
 * was published with while someone rewrites it, which is what makes the Publish button
 * mean something. `updateAgent` therefore never touches a published row — it creates or
 * replaces the draft version sitting above it.
 *
 * Agents may not call SchemaManager (line 723) and nothing here is reachable by an
 * agent; these are operator actions, gated to owner/admin at the route layer.
 */
import { ConflictError, NotFoundError, BadRequestError } from '@bmscore/shared';
import type { Logger } from '@bmscore/shared';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import {
  boundQueryable,
  slugify,
  uniqueKey,
  withTransaction,
  type MetadataCache,
  type MutationContext,
  type Queryable,
} from '@bmscore/records';
import { findDescribedOperation } from '@bmscore/connectors';
import type {
  AgentCollectionPermission,
  AgentConfig,
  AgentConnectorPermission,
  AgentDetail,
  AgentSummary,
  AgentVersion,
  AgentWorkflowPermission,
  CreateAgentInput,
  SetConnectorPermissionsInput,
  SetPermissionsInput,
  SetWorkflowPermissionsInput,
  UpdateAgentInput,
} from './types.js';
import type { ModelFactory } from './model-factory.js';

export interface AgentServiceOptions {
  connections: TenantConnectionManager;
  metadata: MetadataCache;
  models: ModelFactory;
  logger?: Logger;
}

interface AgentRow {
  id: string;
  key: string;
  name: string;
  description: string | null;
  status: string;
  agent_type: string;
  is_enabled: boolean;
  published_version_id: string | null;
  published_version: number | null;
  latest_version: number | null;
  created_at: Date;
  updated_at: Date;
}

const SELECT_AGENTS = `
  SELECT a.id::text                    AS id,
         a.key,
         a.name,
         a.description,
         a.status,
         a.agent_type,
         a.is_enabled,
         a.published_version_id::text  AS published_version_id,
         pv.version                    AS published_version,
         (SELECT max(version) FROM core.agent_versions v WHERE v.agent_id = a.id) AS latest_version,
         a.created_at,
         a.updated_at
    FROM core.agents a
    LEFT JOIN core.agent_versions pv ON pv.id = a.published_version_id
`;

export class AgentService {
  private readonly connections: TenantConnectionManager;
  private readonly metadata: MetadataCache;
  private readonly models: ModelFactory;
  private readonly logger?: Logger;

  constructor(options: AgentServiceOptions) {
    this.connections = options.connections;
    this.metadata = options.metadata;
    this.models = options.models;
    this.logger = options.logger;
  }

  private db(runtime: TenantRuntime): Queryable {
    return boundQueryable(this.connections, runtime);
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async listAgents(scope: WorkspaceScope): Promise<AgentSummary[]> {
    const result = await this.db(scope.runtime).query<AgentRow>(
      `${SELECT_AGENTS} WHERE a.workspace_id = $1 ORDER BY a.name`,
      [scope.workspaceId],
    );
    return result.rows.map(toSummary);
  }

  async getAgent(scope: WorkspaceScope, agentKey: string): Promise<AgentDetail> {
    const db = this.db(scope.runtime);
    const row = await this.requireAgentRow(db, agentKey, scope.workspaceId);
    const agentId = Number(row.id);

    const [versions, permissions, workflows, connectors] = await Promise.all([
      db.query<VersionRow>(
        `SELECT id::text AS id, agent_id::text AS agent_id, version, instructions, model,
                config, created_by, created_at
           FROM core.agent_versions
          WHERE agent_id = $1
          ORDER BY version DESC`,
        [agentId],
      ),
      this.loadPermissions(db, agentId),
      // Both were readable and neither was returned. The workflow axis in particular had
      // been invisible since Phase 4 — see the note on `AgentDetail`.
      this.loadWorkflowPermissions(db, agentId),
      this.loadConnectorPermissions(db, agentId),
    ]);

    const publishedId = row.published_version_id;
    const published = versions.rows.find((v) => v.id === publishedId) ?? null;
    // The draft is the newest version that is not the published one. Publishing does
    // not delete it, so an agent can be published and then edited again immediately.
    const draft = versions.rows.find((v) => v.id !== publishedId) ?? null;

    return {
      ...toSummary(row),
      draft: draft ? toVersion(draft) : null,
      published: published ? toVersion(published) : null,
      permissions,
      workflows,
      connectors,
    };
  }

  // -------------------------------------------------------------------------
  // Mutations
  // -------------------------------------------------------------------------

  async createAgent(
    scope: WorkspaceScope,
    input: CreateAgentInput,
    context: MutationContext,
  ): Promise<AgentDetail> {
    // Validate the model before writing anything, so a rejected model never leaves a
    // half-created agent behind.
    const model = this.models.resolve(input.model).key;

    const key = await withTransaction(this.connections, scope.runtime, async (client) => {
      const existing = await client.query<{ key: string }>(
        'SELECT key FROM core.agents WHERE workspace_id = $1',
        [scope.workspaceId],
      );
      const agentKey = uniqueKey(
        slugify(input.name) || 'agent',
        new Set(existing.rows.map((row) => row.key)),
      );

      const agent = await client.query<{ id: string }>(
        `INSERT INTO core.agents (workspace_id, key, name, description, status, agent_type)
         VALUES ($1, $2, $3, $4, 'draft', 'standard')
         RETURNING id::text AS id`,
        [scope.workspaceId, agentKey, input.name, input.description ?? null],
      );

      const agentId = agent.rows[0]?.id;
      if (!agentId) throw new Error('INSERT returned no agent');

      await client.query(
        `INSERT INTO core.agent_versions (agent_id, version, instructions, model, config, created_by)
         VALUES ($1, 1, $2, $3, $4::jsonb, $5)`,
        [agentId, input.instructions, model, JSON.stringify(input.config ?? {}), context.actor.id],
      );

      await writeAgentAudit(
        client,
        context,
        'agent.created',
        agentKey,
        { name: input.name },
        scope.workspaceId,
      );
      return agentKey;
    });

    this.logger?.info('agent created', { tenant_id: scope.runtime.tenantId, agent_key: key });
    return this.getAgent(scope, key);
  }

  /**
   * Edits the draft. Never mutates a published version — see the file header.
   *
   * The whole update runs in one transaction because it can both rewrite the agent row
   * and create a version row, and a name change that landed without its instructions
   * would be a silent, confusing partial edit.
   */
  async updateAgent(
    scope: WorkspaceScope,
    agentKey: string,
    input: UpdateAgentInput,
    context: MutationContext,
  ): Promise<AgentDetail> {
    const model = input.model === undefined ? undefined : this.models.resolve(input.model).key;

    await withTransaction(this.connections, scope.runtime, async (client) => {
      const row = await this.requireAgentRow(client, agentKey, scope.workspaceId);
      const agentId = Number(row.id);

      if (input.name !== undefined || input.description !== undefined) {
        await client.query(
          `UPDATE core.agents
              SET name        = COALESCE($2, name),
                  description = CASE WHEN $3::boolean THEN $4 ELSE description END,
                  updated_at  = now()
            WHERE id = $1`,
          [agentId, input.name ?? null, input.description !== undefined, input.description ?? null],
        );
      }

      const touchesVersion =
        input.instructions !== undefined || model !== undefined || input.config !== undefined;
      if (!touchesVersion) return;

      const draft = await client.query<VersionRow>(
        `SELECT v.id::text AS id, v.version, v.instructions, v.model, v.config
           FROM core.agent_versions v
          WHERE v.agent_id = $1
            AND (v.id IS DISTINCT FROM $2::bigint)
          ORDER BY v.version DESC
          LIMIT 1`,
        [agentId, row.published_version_id],
      );

      const current = draft.rows[0];

      if (current) {
        await client.query(
          `UPDATE core.agent_versions
              SET instructions = COALESCE($2, instructions),
                  model        = COALESCE($3, model),
                  config       = COALESCE($4::jsonb, config)
            WHERE id = $1`,
          [
            Number(current.id),
            input.instructions ?? null,
            model ?? null,
            input.config === undefined ? null : JSON.stringify(input.config),
          ],
        );
      } else {
        // Published with no draft above it: branch a new version from what is live.
        const base = await client.query<VersionRow>(
          `SELECT instructions, model, config FROM core.agent_versions WHERE id = $1`,
          [row.published_version_id],
        );
        const source = base.rows[0];

        await client.query(
          `INSERT INTO core.agent_versions (agent_id, version, instructions, model, config, created_by)
           VALUES ($1,
                   COALESCE((SELECT max(version) FROM core.agent_versions WHERE agent_id = $1), 0) + 1,
                   $2, $3, $4::jsonb, $5)`,
          [
            agentId,
            input.instructions ?? source?.instructions ?? '',
            model ?? source?.model ?? this.models.defaultModelKey,
            JSON.stringify(input.config ?? source?.config ?? {}),
            context.actor.id,
          ],
        );
      }

      await writeAgentAudit(
        client,
        context,
        'agent.updated',
        agentKey,
        {
          fields: Object.keys(input),
        },
        scope.workspaceId,
      );
    });

    return this.getAgent(scope, agentKey);
  }

  /**
   * Publishes the draft (plan.md line 1150).
   *
   * Refuses an agent with no readable collection. An agent that can reach nothing can
   * only disappoint whoever talks to it, and the failure is far easier to understand
   * here than as a model politely explaining it has no tools.
   */
  async publishAgent(
    scope: WorkspaceScope,
    agentKey: string,
    context: MutationContext,
  ): Promise<AgentDetail> {
    await withTransaction(this.connections, scope.runtime, async (client) => {
      const row = await this.requireAgentRow(client, agentKey, scope.workspaceId);
      const agentId = Number(row.id);

      const draft = await client.query<{ id: string; version: number; model: string }>(
        `SELECT id::text AS id, version, model
           FROM core.agent_versions
          WHERE agent_id = $1 AND (id IS DISTINCT FROM $2::bigint)
          ORDER BY version DESC
          LIMIT 1`,
        [agentId, row.published_version_id],
      );

      const version = draft.rows[0];
      if (!version) {
        throw new ConflictError('There are no unpublished changes to publish.');
      }

      // Re-check the model at publish time. The allowlist is deployment configuration
      // and may have narrowed since the draft was saved.
      this.models.resolve(version.model);

      const grants = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM core.agent_collection_permissions
          WHERE agent_id = $1 AND can_read`,
        [agentId],
      );
      if (Number(grants.rows[0]?.count ?? 0) === 0) {
        throw new BadRequestError(
          'Grant this agent read access to at least one collection before publishing.',
        );
      }

      await client.query(
        `UPDATE core.agents
            SET published_version_id = $2,
                status = 'published',
                current_version = $3,
                updated_at = now()
          WHERE id = $1`,
        [agentId, Number(version.id), version.version],
      );

      await writeAgentAudit(
        client,
        context,
        'agent.published',
        agentKey,
        {
          version: version.version,
        },
        scope.workspaceId,
      );
    });

    this.logger?.info('agent published', {
      tenant_id: scope.runtime.tenantId,
      agent_key: agentKey,
    });
    return this.getAgent(scope, agentKey);
  }

  async archiveAgent(
    scope: WorkspaceScope,
    agentKey: string,
    context: MutationContext,
  ): Promise<AgentDetail> {
    await withTransaction(this.connections, scope.runtime, async (client) => {
      await this.requireAgentRow(client, agentKey, scope.workspaceId);
      await client.query(
        `UPDATE core.agents SET status = 'archived', is_enabled = FALSE, updated_at = now()
          WHERE key = $1 AND workspace_id = $2`,
        [agentKey, scope.workspaceId],
      );
      await writeAgentAudit(client, context, 'agent.archived', agentKey, {}, scope.workspaceId);
    });
    return this.getAgent(scope, agentKey);
  }

  /**
   * Replaces the agent's whole grant set.
   *
   * Wholesale rather than incremental because the UI is a permission grid: it always
   * knows the complete intended state, and a partial update API would let a race
   * between two open tabs produce a set neither operator asked for.
   */
  async setPermissions(
    scope: WorkspaceScope,
    agentKey: string,
    input: SetPermissionsInput,
    context: MutationContext,
  ): Promise<AgentCollectionPermission[]> {
    // Resolved through the scope, so a grant can only ever name a collection this
    // workspace can actually reach. Phase 4 adds the run-time intersection that makes
    // revocation bite; this is the half that gives an admin an error instead of a
    // silent no-op.
    const collections = await this.metadata.list(scope, this.db(scope.runtime));

    const resolved = input.grants.map((grant) => {
      const collection = collections.find((candidate) => candidate.key === grant.collection);
      if (!collection) throw new NotFoundError(`No such collection: "${grant.collection}"`);
      return { ...grant, collectionId: collection.id };
    });

    await withTransaction(this.connections, scope.runtime, async (client) => {
      const row = await this.requireAgentRow(client, agentKey, scope.workspaceId);
      const agentId = Number(row.id);

      const keep = resolved.filter((g) => g.read || g.create || g.update || g.delete);

      await client.query(
        `DELETE FROM core.agent_collection_permissions
          WHERE agent_id = $1 AND NOT (collection_id = ANY($2::bigint[]))`,
        [agentId, keep.map((g) => g.collectionId)],
      );

      for (const grant of keep) {
        await client.query(
          `INSERT INTO core.agent_collection_permissions
             (agent_id, collection_id, can_read, can_create, can_update, can_delete)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (agent_id, collection_id) DO UPDATE
             SET can_read = EXCLUDED.can_read,
                 can_create = EXCLUDED.can_create,
                 can_update = EXCLUDED.can_update,
                 can_delete = EXCLUDED.can_delete,
                 updated_at = now()`,
          [agentId, grant.collectionId, grant.read, grant.create, grant.update, grant.delete],
        );
      }

      await writeAgentAudit(
        client,
        context,
        'agent.permissions_changed',
        agentKey,
        {
          collections: keep.map((g) => g.collection),
        },
        scope.workspaceId,
      );
    });

    const db = this.db(scope.runtime);
    const row = await this.requireAgentRow(db, agentKey, scope.workspaceId);
    return this.loadPermissions(db, Number(row.id));
  }

  /**
   * Grants an agent the right to start named workflows (migration 0005, Appendix D4.1).
   *
   * `core.agent_workflow_permissions` has had a reader since Phase 4 — `loadPermissions`
   * in permissions.ts — and no writer, which left `startWorkflow` permanently denied for
   * every agent. This is that writer.
   *
   * Wholesale replacement, exactly like `setPermissions`: what is not in `grants` is
   * revoked, so the table always reflects the caller's complete intent rather than an
   * accumulation of past ones.
   */
  async setWorkflowPermissions(
    scope: WorkspaceScope,
    agentKey: string,
    input: SetWorkflowPermissionsInput,
    context: MutationContext,
  ): Promise<AgentWorkflowPermission[]> {
    await withTransaction(this.connections, scope.runtime, async (client) => {
      const row = await this.requireAgentRow(client, agentKey, scope.workspaceId);
      const agentId = Number(row.id);

      const resolved = [];
      for (const grant of input.grants) {
        const found = await client.query<{ id: string }>(
          // A workflow grant may only name a workflow in the same workspace: workflows
          // are not shareable in v1, so there is no cross-workspace case to allow.
          `SELECT id FROM core.workflows WHERE key = $1 AND workspace_id = $2`,
          [grant.workflow, scope.workspaceId],
        );
        const workflowId = found.rows[0]?.id;
        if (!workflowId) throw new NotFoundError(`No such workflow: "${grant.workflow}"`);
        resolved.push({ ...grant, workflowId: Number(workflowId) });
      }

      const keep = resolved.filter((grant) => grant.start);

      await client.query(
        `DELETE FROM core.agent_workflow_permissions
          WHERE agent_id = $1 AND NOT (workflow_id = ANY($2::bigint[]))`,
        [agentId, keep.map((grant) => grant.workflowId)],
      );

      for (const grant of keep) {
        await client.query(
          `INSERT INTO core.agent_workflow_permissions (agent_id, workflow_id, can_start)
           VALUES ($1, $2, $3)
           ON CONFLICT (agent_id, workflow_id) DO UPDATE
             SET can_start = EXCLUDED.can_start, updated_at = now()`,
          [agentId, grant.workflowId, grant.start],
        );
      }

      await writeAgentAudit(
        client,
        context,
        'agent.workflow_permissions_changed',
        agentKey,
        {
          workflows: keep.map((grant) => grant.workflow),
        },
        scope.workspaceId,
      );
    });

    const db = this.db(scope.runtime);
    const row = await this.requireAgentRow(db, agentKey, scope.workspaceId);
    return this.loadWorkflowPermissions(db, Number(row.id));
  }

  /**
   * Grants an agent named connector operations (§2.28, migration 0010).
   *
   * Wholesale replacement, exactly like `setPermissions` and `setWorkflowPermissions`:
   * what is not in `grants` is revoked. The permission grid always knows its complete
   * intended state, and a partial-update API would let two open tabs race into a set
   * neither operator asked for.
   *
   * ## Validated against the descriptor, not accepted as typed
   *
   * The connector key and the operation key are checked against the compiled catalogue
   * before anything is written, and `action` is taken **from the descriptor** rather than
   * from the request. A caller cannot invent an operation, and cannot grant
   * `create_contact` while labelling it a read — which matters because `action` is what
   * the audit trail and the grid report, and because a `write` is a mutation of the
   * customer's accounting system.
   *
   * ## Not intersected with `scope.reachable`
   *
   * Mirrors the workflow axis, not the collection one. A connector is not shareable, so
   * there is no ceiling to intersect against; the guard is `requireAgentRow`, which is
   * workspace-scoped, exactly as at `setWorkflowPermissions`.
   */
  async setConnectorPermissions(
    scope: WorkspaceScope,
    agentKey: string,
    input: SetConnectorPermissionsInput,
    context: MutationContext,
  ): Promise<AgentConnectorPermission[]> {
    const keep: { connector: string; operation: string; action: 'read' | 'write' }[] = [];
    for (const grant of input.grants) {
      const described = findDescribedOperation(grant.connector, grant.operation);
      if (!described) {
        throw new NotFoundError(
          `No such connector operation: "${grant.connector}.${grant.operation}"`,
        );
      }
      // A `false` row is a revocation, so it is validated and then dropped rather than
      // stored as a row meaning "not allowed" — same convention as `setPermissions`.
      if (!grant.allow) continue;
      keep.push({
        connector: grant.connector,
        operation: grant.operation,
        action: described.operation.action,
      });
    }

    await withTransaction(this.connections, scope.runtime, async (client) => {
      const row = await this.requireAgentRow(client, agentKey, scope.workspaceId);
      const agentId = Number(row.id);

      // Deleting by the pair rather than by connector: a grid that posts only Xero must
      // not silently revoke a Sage grant it never rendered.
      await client.query(
        `DELETE FROM core.agent_connector_permissions
          WHERE agent_id = $1
            AND (connector_key || '.' || operation_key) <> ALL($2::text[])`,
        [agentId, keep.map((grant) => `${grant.connector}.${grant.operation}`)],
      );

      for (const grant of keep) {
        await client.query(
          `INSERT INTO core.agent_connector_permissions
             (agent_id, connector_key, operation_key, action)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (agent_id, connector_key, operation_key) DO UPDATE
             SET action = EXCLUDED.action, updated_at = now()`,
          [agentId, grant.connector, grant.operation, grant.action],
        );
      }

      await writeAgentAudit(
        client,
        context,
        'agent.connector_permissions_changed',
        agentKey,
        {
          operations: keep.map((grant) => `${grant.connector}.${grant.operation}`),
          // Recorded separately so "who gave this agent write access to Xero?" is
          // answerable from the audit log without re-deriving it from the descriptor,
          // which may have changed since.
          writes: keep.filter((grant) => grant.action === 'write').length,
        },
        scope.workspaceId,
      );
    });

    const db = this.db(scope.runtime);
    const row = await this.requireAgentRow(db, agentKey, scope.workspaceId);
    return this.loadConnectorPermissions(db, Number(row.id));
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async loadConnectorPermissions(
    db: Queryable,
    agentId: number,
  ): Promise<AgentConnectorPermission[]> {
    const result = await db.query<{
      connector_key: string;
      operation_key: string;
      action: 'read' | 'write';
    }>(
      `SELECT connector_key, operation_key, action
         FROM core.agent_connector_permissions
        WHERE agent_id = $1
        ORDER BY connector_key, operation_key`,
      [agentId],
    );

    return result.rows.map((row) => ({
      connectorKey: row.connector_key,
      operationKey: row.operation_key,
      action: row.action,
    }));
  }

  private async loadWorkflowPermissions(
    db: Queryable,
    agentId: number,
  ): Promise<AgentWorkflowPermission[]> {
    const result = await db.query<{
      workflow_id: string;
      workflow_key: string;
      workflow_name: string;
      can_start: boolean;
    }>(
      `SELECT p.workflow_id::text AS workflow_id,
              w.key               AS workflow_key,
              w.name              AS workflow_name,
              p.can_start
         FROM core.agent_workflow_permissions p
         JOIN core.workflows w ON w.id = p.workflow_id
        WHERE p.agent_id = $1
        ORDER BY w.name`,
      [agentId],
    );

    return result.rows.map((row) => ({
      workflowId: Number(row.workflow_id),
      workflowKey: row.workflow_key,
      workflowName: row.workflow_name,
      canStart: row.can_start,
    }));
  }

  private async requireAgentRow(
    db: Queryable,
    agentKey: string,
    workspaceId: number,
  ): Promise<AgentRow> {
    const result = await db.query<AgentRow>(
      `${SELECT_AGENTS} WHERE a.key = $1 AND a.workspace_id = $2`,
      [agentKey, workspaceId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError(`No such agent: "${agentKey}"`);
    return row;
  }

  private async loadPermissions(
    db: Queryable,
    agentId: number,
  ): Promise<AgentCollectionPermission[]> {
    const result = await db.query<{
      collection_id: string;
      collection_key: string;
      collection_name: string;
      can_read: boolean;
      can_create: boolean;
      can_update: boolean;
      can_delete: boolean;
    }>(
      `SELECT p.collection_id::text AS collection_id,
              c.key                 AS collection_key,
              c.name                AS collection_name,
              p.can_read, p.can_create, p.can_update, p.can_delete
         FROM core.agent_collection_permissions p
         JOIN core.collections c ON c.id = p.collection_id
        WHERE p.agent_id = $1
        ORDER BY c.name`,
      [agentId],
    );

    return result.rows.map((row) => ({
      collectionId: Number(row.collection_id),
      collectionKey: row.collection_key,
      collectionName: row.collection_name,
      canRead: row.can_read,
      canCreate: row.can_create,
      canUpdate: row.can_update,
      canDelete: row.can_delete,
    }));
  }
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

interface VersionRow {
  id: string;
  agent_id?: string;
  version: number;
  instructions: string;
  model: string;
  config: unknown;
  created_by?: string | null;
  created_at?: Date;
}

function toSummary(row: AgentRow): AgentSummary {
  return {
    id: Number(row.id),
    key: row.key,
    name: row.name,
    description: row.description,
    status: row.status as AgentSummary['status'],
    agentType: row.agent_type as AgentSummary['agentType'],
    publishedVersion: row.published_version,
    latestVersion: row.latest_version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toVersion(row: VersionRow): AgentVersion {
  return {
    id: Number(row.id),
    agentId: Number(row.agent_id ?? 0),
    version: row.version,
    instructions: row.instructions,
    model: row.model,
    config: (row.config ?? {}) as AgentConfig,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at?.toISOString() ?? new Date(0).toISOString(),
  };
}

/**
 * Audit rows for agent lifecycle events (plan.md §48 lines 1863-1867).
 *
 * Written on the same connection and inside the same transaction as the change, exactly
 * as `@bmscore/records` does — a published agent always has its audit row, and a rolled
 * back publish leaves none.
 */
async function writeAgentAudit(
  db: Queryable,
  context: MutationContext,
  action: string,
  agentKey: string,
  metadata: Record<string, unknown>,
  workspaceId: number,
): Promise<void> {
  await db.query(
    `INSERT INTO core.audit_events
       (actor_type, actor_id, action, resource_type, resource_id, metadata, request_id,
        workspace_id)
     VALUES ($1, $2, $3, 'agent', $4, $5::jsonb, $6, $7)`,
    [
      context.actor.type,
      context.actor.id,
      action,
      agentKey,
      JSON.stringify(metadata),
      context.requestId ?? null,
      workspaceId,
    ],
  );
}
