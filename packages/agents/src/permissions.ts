/**
 * Agent collection permissions (plan.md §25 lines 1087-1097, §28 lines 1236-1249).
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
 * The set is loaded once per agent run rather than per tool call. That is a deliberate
 * trade: a tool call costs no extra round trip, and a permission edit takes effect on
 * the next run rather than mid-conversation. Mid-run revocation would mean re-reading
 * `core.agent_collection_permissions` on every tool invocation, and a conversation that
 * silently changed what it could do halfway through is harder to reason about — and to
 * audit — than one that is consistent from start to finish.
 */
import { ForbiddenError } from '@bmscore/shared';
import type { Queryable } from '@bmscore/records';

export const AGENT_ACTIONS = ['read', 'create', 'update', 'delete'] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

export interface CollectionGrant {
  collectionId: number;
  collectionKey: string;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
}

const LOAD_SQL = `
  SELECT p.collection_id::text AS collection_id,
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

  constructor(grants: readonly CollectionGrant[]) {
    this.byKey = new Map(grants.map((grant) => [grant.collectionKey, grant]));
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

export async function loadPermissions(db: Queryable, agentId: number): Promise<PermissionSet> {
  const result = await db.query<{
    collection_id: string;
    collection_key: string;
    can_read: boolean;
    can_create: boolean;
    can_update: boolean;
    can_delete: boolean;
  }>(LOAD_SQL, [agentId]);

  return new PermissionSet(
    result.rows.map((row) => ({
      collectionId: Number(row.collection_id),
      collectionKey: row.collection_key,
      canRead: row.can_read,
      canCreate: row.can_create,
      canUpdate: row.can_update,
      canDelete: row.can_delete,
    })),
  );
}
