/**
 * Agent permissions (plan.md §25 lines 1087-1097, §28 lines 1236-1249).
 *
 * The launch-blocking rule this enforces is line 2087: "Agent cannot access collections
 * outside permission grants."
 *
 * Two properties matter more than the mechanics:
 *
 *   1. **Deny by default.** A collection with no grant row is unreachable. Adding a
 *      collection to a tenant therefore never widens an existing agent's reach.
 *   2. **Prompt instructions are never authorization** (line 1249). The permission set
 *      is resolved from the database before the model is ever constructed, and every
 *      tool re-checks it. Nothing the model emits can influence it.
 *
 * There are two axes, because §28 asks a question the collection grants cannot answer.
 * `startWorkflow` has no collection to check against — and starting a workflow is not a
 * small privilege, because a workflow writes wherever *its* steps reach, which may be
 * well outside the agent's own grants. Without a second axis, any published agent could
 * launder a write it was never given by starting a workflow that performs it. So
 * `core.agent_workflow_permissions` (migration 0005) grants workflows the same way
 * collections are granted, and with the same deny-by-default rule.
 *
 * Requesting a human approval is gated differently, by `agent_versions.config`, because
 * it is not a resource grant: it creates no data and escalates nothing — it asks a
 * person to decide. That is a property of how the agent was configured, and it lives
 * beside `memoryEnabled` where the other such properties are.
 *
 * The set is loaded once per agent run rather than per tool call. That is a deliberate
 * trade: a tool call costs no extra round trip, and a permission edit takes effect on
 * the next run rather than mid-conversation. Mid-run revocation would mean re-reading
 * `core.agent_collection_permissions` on every tool invocation, and a conversation that
 * silently changed what it could do halfway through is harder to reason about — and to
 * audit — than one that is consistent from start to finish.
 */
import { ForbiddenError } from '@bmscore/shared';
import type { Queryable } from '@bmscore/records';
import type { WorkspaceScope } from '@bmscore/workspaces';

export const AGENT_ACTIONS = ['read', 'create', 'update', 'delete'] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

export interface WorkflowGrant {
  workflowId: number;
  workflowKey: string;
  canStart: boolean;
}

/**
 * One granted connector operation.
 *
 * `action` is carried rather than looked up, for the same reason the column exists
 * (migration 0010): the grant records what was approved at the time it was approved, and
 * an adapter that later reclassifies `create_contact` from write to read must not
 * silently rewrite what an administrator agreed to.
 */
export interface ConnectorGrant {
  connectorKey: string;
  operationKey: string;
  action: 'read' | 'write';
}

export interface CollectionGrant {
  collectionId: number;
  collectionKey: string;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
}

const LOAD_WORKFLOW_SQL = `
  SELECT p.workflow_id::text AS workflow_id,
         w.key               AS workflow_key,
         p.can_start
    FROM core.agent_workflow_permissions p
    JOIN core.workflows w ON w.id = p.workflow_id
   WHERE p.agent_id = $1
   ORDER BY w.key
`;

/**
 * No join, and that is the point.
 *
 * `LOAD_SQL` joins `core.collections` to pick up `workspace_id`, because collection
 * grants are intersected against the workspace's reachable set at run time. Connector
 * grants are not: a connector is not shareable, so there is no ceiling to intersect
 * against, and the guard is the workspace-scoped agent lookup at write time — exactly as
 * `LOAD_WORKFLOW_SQL` above. Mirroring the *workflow* axis rather than the collection one
 * is a deliberate choice, recorded in 0010's header.
 */
const LOAD_CONNECTOR_SQL = `
  SELECT p.connector_key,
         p.operation_key,
         p.action
    FROM core.agent_connector_permissions p
   WHERE p.agent_id = $1
   ORDER BY p.connector_key, p.operation_key
`;

const LOAD_SQL = `
  SELECT p.collection_id::text AS collection_id,
         c.workspace_id::text  AS workspace_id,
         c.key                 AS collection_key,
         p.can_read,
         p.can_create,
         p.can_update,
         p.can_delete
    FROM core.agent_collection_permissions p
    JOIN core.collections c ON c.id = p.collection_id
   WHERE p.agent_id = $1
   ORDER BY c.key
`;

/**
 * One agent's resolved grants, keyed by collection key.
 *
 * Immutable once built. `assertCan` is the only way through, and it throws rather than
 * returning false so that a caller cannot forget to check the result.
 */
export class PermissionSet {
  private readonly byKey: Map<string, CollectionGrant>;
  private readonly workflowsByKey: Map<string, WorkflowGrant>;
  private readonly connectorsByKey: Map<string, ConnectorGrant>;
  private readonly mayRequestApproval: boolean;

  constructor(
    grants: readonly CollectionGrant[],
    workflowGrants: readonly WorkflowGrant[] = [],
    mayRequestApproval = false,
    connectorGrants: readonly ConnectorGrant[] = [],
  ) {
    this.byKey = new Map(grants.map((grant) => [grant.collectionKey, grant]));
    this.workflowsByKey = new Map(workflowGrants.map((grant) => [grant.workflowKey, grant]));
    // Keyed on the pair, because the grain of the grant is the operation, not the
    // connector — see 0010. A `Map<connector, Set<operation>>` would make
    // "may this agent use Xero at all?" easy and the question that actually gets asked
    // — "may it call *this*?" — a two-step lookup.
    this.connectorsByKey = new Map(
      connectorGrants.map((grant) => [`${grant.connectorKey}.${grant.operationKey}`, grant]),
    );
    this.mayRequestApproval = mayRequestApproval;
  }

  /** Workflows the agent may start — what `start_workflow` will offer it. */
  startableWorkflows(): string[] {
    return [...this.workflowsByKey.values()].filter((g) => g.canStart).map((g) => g.workflowKey);
  }

  canStartWorkflow(workflowKey: string): boolean {
    return this.workflowsByKey.get(workflowKey)?.canStart ?? false;
  }

  /**
   * The enforcement point for workflow tools.
   *
   * Refuses identically whether the workflow is ungranted or does not exist, for the
   * same reason `ControlPlaneTenantRuntimeResolver` does: distinguishing them would let
   * an agent enumerate a tenant's workflows by asking for them one at a time.
   */
  assertCanStartWorkflow(workflowKey: string): void {
    if (this.canStartWorkflow(workflowKey)) return;
    throw new ForbiddenError(
      `This agent does not have permission to start the workflow "${workflowKey}".`,
    );
  }

  /**
   * Connector operations the agent may perform, as `connector.operation` pairs.
   *
   * Used to decide which connector tools to build at all — an agent granted nothing gets
   * no connector tool rather than one that always refuses, mirroring how the workflow
   * tools are omitted when no engine is configured (`tool-registry.ts`).
   */
  grantedConnectorOperations(): ConnectorGrant[] {
    return [...this.connectorsByKey.values()];
  }

  canUseConnector(connectorKey: string, operationKey: string): boolean {
    return this.connectorsByKey.has(`${connectorKey}.${operationKey}`);
  }

  /**
   * The enforcement point for the connector tool.
   *
   * Refuses identically whether the operation is ungranted, unknown to the adapter, or
   * belongs to a connector this deployment does not offer — the same anti-enumeration
   * reasoning as `assertCanStartWorkflow`. A message that distinguished them would let an
   * agent map a tenant's finance stack one refusal at a time, and on a public channel the
   * thing doing the asking may be a stranger.
   */
  assertCanUseConnector(connectorKey: string, operationKey: string): void {
    if (this.canUseConnector(connectorKey, operationKey)) return;
    throw new ForbiddenError(
      `This agent does not have permission to perform "${operationKey}" on ${connectorKey}.`,
    );
  }

  canRequestApproval(): boolean {
    return this.mayRequestApproval;
  }

  assertCanRequestApproval(): void {
    if (this.mayRequestApproval) return;
    throw new ForbiddenError('This agent is not configured to request human approvals.');
  }

  /** Collections the agent may at least read — what it is allowed to know exists. */
  readableCollections(): string[] {
    return [...this.byKey.values()].filter((g) => g.canRead).map((g) => g.collectionKey);
  }

  grants(): CollectionGrant[] {
    return [...this.byKey.values()];
  }

  can(collectionKey: string, action: AgentAction): boolean {
    const grant = this.byKey.get(collectionKey);
    if (!grant) return false;

    switch (action) {
      case 'read':
        return grant.canRead;
      case 'create':
        return grant.canCreate;
      case 'update':
        return grant.canUpdate;
      case 'delete':
        return grant.canDelete;
    }
  }

  /**
   * The enforcement point. Throws ForbiddenError unless the grant exists.
   *
   * The message names the collection and the action deliberately. plan.md line 2401
   * requires an ungranted attempt to *fail* — a tool that quietly returned nothing
   * would leave the model to invent an explanation, and the user to wonder why their
   * agent was lying. Telling the model exactly what it lacks lets it say so plainly.
   *
   * It reveals nothing sensitive: the agent's own grants are configuration its operator
   * chose, and a collection it cannot read is refused identically whether or not it
   * exists.
   */
  assertCan(collectionKey: string, action: AgentAction): void {
    if (this.can(collectionKey, action)) return;
    throw new ForbiddenError(
      `This agent does not have permission to ${action} records in "${collectionKey}".`,
    );
  }
}

/**
 * Resolves one agent's grants **within a workspace**.
 *
 * This is where the composition rule lives, and it is the single highest-risk thing in
 * the workspace feature: **an agent grant and a workspace share are AND-ed, never OR-ed.**
 *
 *   - A collection in the agent's own workspace passes through at its stored grant.
 *   - A collection in another workspace passes through only if a share names it, and
 *     then only at `min(grant, share)`. An agent granted read *and write* on a
 *     collection its workspace can see read-only gets read.
 *   - A collection in another workspace with no share is **dropped entirely**, not
 *     zeroed — so it never appears in `readableCollections()`, never reaches the system
 *     prompt, and `list_collections` cannot mention it. Zeroing it would leave the key
 *     visible and turn the tool list into an enumeration oracle.
 *
 * It happens here rather than in `assertCan` because `PermissionSet` would then have to
 * carry the `ReachableSet` as state and every future construction site could omit it;
 * and rather than in the tools because there are nine of them and `request_approval` has
 * no collection to check, so the pattern would be inconsistent from the first day.
 * `loadPermissions` has exactly one production caller, once per run, and one call site
 * cannot be forgotten.
 *
 * The intersection is done at **run** time, not only when the grant was written, because
 * a share can be revoked afterwards. `setPermissions` validates too, but that is there to
 * give an administrator an error rather than a silent no-op; this is the security
 * boundary.
 */
export async function loadPermissions(
  db: Queryable,
  scope: WorkspaceScope,
  agentId: number,
  options: { canRequestApproval?: boolean } = {},
): Promise<PermissionSet> {
  const result = await db.query<{
    collection_id: string;
    workspace_id: string;
    collection_key: string;
    can_read: boolean;
    can_create: boolean;
    can_update: boolean;
    can_delete: boolean;
  }>(LOAD_SQL, [agentId]);

  const workflows = await db.query<{
    workflow_id: string;
    workflow_key: string;
    can_start: boolean;
  }>(LOAD_WORKFLOW_SQL, [agentId]);

  const connectors = await db.query<{
    connector_key: string;
    operation_key: string;
    action: 'read' | 'write';
  }>(LOAD_CONNECTOR_SQL, [agentId]);

  const grants: CollectionGrant[] = [];
  for (const row of result.rows) {
    const resource = {
      id: Number(row.collection_id),
      workspaceId: Number(row.workspace_id),
    };

    const effective = scope.reachable.intersect(resource, {
      canRead: row.can_read,
      canCreate: row.can_create,
      canUpdate: row.can_update,
      canDelete: row.can_delete,
    });

    // Unreachable: dropped, not zeroed. See the note above.
    if (!effective) continue;

    grants.push({
      collectionId: resource.id,
      collectionKey: row.collection_key,
      ...effective,
    });
  }

  return new PermissionSet(
    grants,
    workflows.rows.map((row) => ({
      workflowId: Number(row.workflow_id),
      workflowKey: row.workflow_key,
      canStart: row.can_start,
    })),
    options.canRequestApproval ?? false,
    connectors.rows.map((row) => ({
      connectorKey: row.connector_key,
      operationKey: row.operation_key,
      action: row.action,
    })),
  );
}
