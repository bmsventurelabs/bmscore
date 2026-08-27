/**
 * Cross-workspace collection shares — the deliberate exception to "workspaces cannot see
 * each other".
 *
 * Deny by default, exactly like `core.agent_collection_permissions`: a collection with no
 * row here is unreachable from every other workspace, so creating a collection never
 * widens anything.
 *
 * ## Who may grant
 *
 * Organisation `owner`/`admin`, never a workspace admin — enforced by the route, but the
 * reason belongs here. A share crosses a boundary, so the person authorising it needs
 * authority over *both* sides. Letting the owning workspace's admin push a share into
 * another workspace raises a consent question (must the receiving side accept?) that v1
 * does not answer, and inventing a new authority as a side effect of a feature is the
 * thing `decisions.md` §2.11 declines to do.
 *
 * ## What a share is worth
 *
 * A ceiling, never a permission — see `ReachableSet.intersect`. Granting `can_update`
 * does not give anyone update; it stops the workspace's own permissions being clamped
 * below update. Effective access is always the AND.
 *
 * v1 shares collections only. Agents and workflows stay workspace-local, because sharing
 * an agent implicitly shares read of everything that agent can reach, and that needs a
 * grant-time UI that says so before it needs a schema.
 */
import { BadRequestError, NotFoundError } from '@bmscore/shared';
import { toWorkspaceId, type Queryable, type WorkspaceMutationContext } from './types.js';
import type { AccessCeiling } from './reachable.js';
import { writeWorkspaceAudit } from './workspace-service.js';

export interface CollectionShare extends AccessCeiling {
  id: number;
  collectionId: number;
  collectionKey: string;
  ownerWorkspaceId: number;
  ownerWorkspaceKey: string;
  granteeWorkspaceId: number;
  granteeWorkspaceKey: string;
}

interface ShareRow {
  id: string;
  collection_id: string;
  collection_key: string;
  owner_workspace_id: string;
  owner_workspace_key: string;
  grantee_workspace_id: string;
  grantee_workspace_key: string;
  can_read: boolean;
  can_create: boolean;
  can_update: boolean;
  can_delete: boolean;
}

const SHARE_SELECT = `
  SELECT s.id::text                   AS id,
         s.collection_id::text        AS collection_id,
         c.key                        AS collection_key,
         s.owner_workspace_id::text   AS owner_workspace_id,
         ow.key                       AS owner_workspace_key,
         s.grantee_workspace_id::text AS grantee_workspace_id,
         gw.key                       AS grantee_workspace_key,
         s.can_read, s.can_create, s.can_update, s.can_delete
    FROM core.resource_shares s
    JOIN core.collections c  ON c.id  = s.collection_id
    JOIN core.workspaces  ow ON ow.id = s.owner_workspace_id
    JOIN core.workspaces  gw ON gw.id = s.grantee_workspace_id
`;

function toShare(row: ShareRow): CollectionShare {
  return {
    id: toWorkspaceId(row.id),
    collectionId: toWorkspaceId(row.collection_id),
    collectionKey: row.collection_key,
    ownerWorkspaceId: toWorkspaceId(row.owner_workspace_id),
    ownerWorkspaceKey: row.owner_workspace_key,
    granteeWorkspaceId: toWorkspaceId(row.grantee_workspace_id),
    granteeWorkspaceKey: row.grantee_workspace_key,
    canRead: row.can_read,
    canCreate: row.can_create,
    canUpdate: row.can_update,
    canDelete: row.can_delete,
  };
}

/** Every share in the tenant — the answer to "what can see what?" in one query. */
export async function listShares(db: Queryable): Promise<CollectionShare[]> {
  const result = await db.query<ShareRow>(
    `${SHARE_SELECT} ORDER BY ow.key, c.key, gw.key`,
  );
  return result.rows.map(toShare);
}

export interface GrantShareInput {
  collectionId: number;
  granteeWorkspaceId: number;
  canRead?: boolean;
  canCreate?: boolean;
  canUpdate?: boolean;
  canDelete?: boolean;
}

/**
 * Grants — or re-grants — one workspace access to one collection.
 *
 * The owning workspace is read from the collection rather than taken from the caller: it
 * is a fact about the collection, and accepting it as a parameter would let a caller
 * claim a collection belongs to a workspace it does not.
 *
 * Upsert, so adjusting a grant is the same call as making one. Granting nothing at all
 * is refused rather than stored: a row with four `false`s reads as "shared" in every
 * listing while granting nothing, which is precisely the sort of thing that gets
 * misread during an incident. Revoking is `revokeShare`.
 */
export async function grantShare(
  db: Queryable,
  input: GrantShareInput,
  context: WorkspaceMutationContext,
): Promise<CollectionShare> {
  const ceiling = {
    canRead: input.canRead ?? false,
    canCreate: input.canCreate ?? false,
    canUpdate: input.canUpdate ?? false,
    canDelete: input.canDelete ?? false,
  };

  if (!ceiling.canRead && (ceiling.canCreate || ceiling.canUpdate || ceiling.canDelete)) {
    throw new BadRequestError('A share that grants writes must also grant read');
  }
  if (!ceiling.canRead) {
    throw new BadRequestError('A share must grant at least read; use revoke to remove one');
  }

  const owner = await db.query<{ workspace_id: string }>(
    `SELECT workspace_id::text AS workspace_id FROM core.collections WHERE id = $1`,
    [input.collectionId],
  );
  const ownerRow = owner.rows[0];
  if (!ownerRow) throw new NotFoundError('No such collection');

  const ownerWorkspaceId = toWorkspaceId(ownerRow.workspace_id);
  if (ownerWorkspaceId === input.granteeWorkspaceId) {
    throw new BadRequestError('A workspace already has full access to its own collections');
  }

  const inserted = await db.query<{ id: string }>(
    `INSERT INTO core.resource_shares
       (collection_id, owner_workspace_id, grantee_workspace_id,
        can_read, can_create, can_update, can_delete, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (collection_id, grantee_workspace_id) DO UPDATE
       SET can_read   = EXCLUDED.can_read,
           can_create = EXCLUDED.can_create,
           can_update = EXCLUDED.can_update,
           can_delete = EXCLUDED.can_delete,
           updated_at = now()
     RETURNING id::text AS id`,
    [
      input.collectionId,
      ownerWorkspaceId,
      input.granteeWorkspaceId,
      ceiling.canRead,
      ceiling.canCreate,
      ceiling.canUpdate,
      ceiling.canDelete,
      context.actorId,
    ],
  );

  const id = inserted.rows[0]?.id;
  if (!id) throw new Error('INSERT ... RETURNING produced no row');

  await writeWorkspaceAudit(
    db,
    context,
    'workspace.share_granted',
    id,
    {
      collection_id: input.collectionId,
      grantee_workspace_id: input.granteeWorkspaceId,
      ...ceiling,
    },
    ownerWorkspaceId,
  );

  const result = await db.query<ShareRow>(`${SHARE_SELECT} WHERE s.id = $1`, [id]);
  const row = result.rows[0];
  if (!row) throw new Error('Share disappeared immediately after being written');
  return toShare(row);
}

/**
 * Removes a share.
 *
 * Takes effect on the next request or agent run, not mid-flight — the same snapshot
 * trade `PermissionSet` documents. It is the reason an agent's stored grants are
 * intersected at *run* time rather than only validated when they were written: a
 * revocation must bite without anyone going back to rewrite the agent.
 */
export async function revokeShare(
  db: Queryable,
  collectionId: number,
  granteeWorkspaceId: number,
  context: WorkspaceMutationContext,
): Promise<void> {
  await db.query(
    `DELETE FROM core.resource_shares WHERE collection_id = $1 AND grantee_workspace_id = $2`,
    [collectionId, granteeWorkspaceId],
  );

  await writeWorkspaceAudit(
    db,
    context,
    'workspace.share_revoked',
    String(collectionId),
    { collection_id: collectionId, grantee_workspace_id: granteeWorkspaceId },
    // Attributed to the *grantee*: the workspace that lost access is the one whose
    // audit trail the change belongs in. `grantShare` records it against the owner,
    // which is the workspace that made the decision.
    granteeWorkspaceId,
  );
}
