/**
 * What one workspace can reach.
 *
 * Two things, resolved once per request and then never re-read: the workspace the caller
 * is in, and the `core.resource_shares` rows granting it access to collections owned by
 * other workspaces.
 *
 * ## The rule this type exists to make unavoidable
 *
 * A share is a **ceiling, not a permission**. Effective access is always the AND of the
 * share and whatever the caller already had. An agent granted read *and write* on a
 * collection that its workspace can only see read-only gets read. If the two were ever
 * OR-ed — or checked independently and both allowed to pass — the share row would be
 * decorative, which is the single highest-risk way this feature can be got wrong.
 *
 * `ceilingFor` is therefore the only way to ask the question, and it returns the ceiling
 * rather than a boolean, so a caller that wants "may I write?" has to look at the write
 * bit of a value it obtained by naming the collection's owning workspace. There is no
 * overload that answers without the owner.
 *
 * ## Why it is a snapshot
 *
 * Resolved once, at the start of a request or an agent run, exactly as `PermissionSet`
 * is. The trade is the same one that file already documents: a share edit takes effect
 * on the next request rather than midway through this one, and an operation that
 * silently changed what it could reach halfway through is harder to reason about, and to
 * audit, than one that is consistent from start to finish.
 */
import { toWorkspaceId, type Queryable } from './types.js';

/** The four actions a share can grant. Mirrors `AgentAction` in `@bmscore/agents`. */
export const SHARE_ACTIONS = ['read', 'create', 'update', 'delete'] as const;
export type ShareAction = (typeof SHARE_ACTIONS)[number];

/** What a caller may do with one collection — a ceiling, never a grant on its own. */
export interface AccessCeiling {
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
}

/** One row of `core.resource_shares`, resolved for the grantee. */
export interface ShareGrant extends AccessCeiling {
  collectionId: number;
  ownerWorkspaceId: number;
}

/** A collection, reduced to the two facts reachability depends on. */
export interface OwnedResource {
  id: number;
  workspaceId: number;
}

/** Everything the caller's own workspace owns is reachable without limit. */
const OWNED: AccessCeiling = Object.freeze({
  canRead: true,
  canCreate: true,
  canUpdate: true,
  canDelete: true,
});

export class ReachableSet {
  private readonly shares: Map<number, ShareGrant>;

  constructor(
    readonly workspaceId: number,
    shares: readonly ShareGrant[] = [],
  ) {
    this.shares = new Map(shares.map((share) => [share.collectionId, share]));
  }

  /** Does this collection belong to the caller's own workspace? */
  owns(resource: OwnedResource): boolean {
    return resource.workspaceId === this.workspaceId;
  }

  /**
   * The ceiling on one collection, or `undefined` if it is not reachable at all.
   *
   * Own-workspace collections come back unrestricted. A collection in another workspace
   * comes back only if a share row names it, carrying that row's four booleans.
   */
  ceilingFor(resource: OwnedResource): AccessCeiling | undefined {
    if (this.owns(resource)) return OWNED;
    return this.shares.get(resource.id);
  }

  /** Whether the collection is visible at all. Equivalent to `ceilingFor(...) !== undefined`. */
  includes(resource: OwnedResource): boolean {
    return this.ceilingFor(resource) !== undefined;
  }

  /**
   * Intersects a caller's existing grant with this scope's ceiling.
   *
   * **This is the AND.** Anything that composes a per-resource permission with workspace
   * reachability goes through here rather than writing its own `&&`, so there is one
   * place to read and one place to get wrong. Returns `undefined` when the collection is
   * unreachable — which callers should treat as "does not exist", not as "forbidden",
   * for the same non-enumeration reason the tenant resolver returns a generic error.
   */
  intersect(resource: OwnedResource, grant: AccessCeiling): AccessCeiling | undefined {
    const ceiling = this.ceilingFor(resource);
    if (!ceiling) return undefined;
    return {
      canRead: grant.canRead && ceiling.canRead,
      canCreate: grant.canCreate && ceiling.canCreate,
      canUpdate: grant.canUpdate && ceiling.canUpdate,
      canDelete: grant.canDelete && ceiling.canDelete,
    };
  }

  /** Collection ids shared *into* this workspace. Does not include what it owns. */
  sharedCollectionIds(): number[] {
    return [...this.shares.keys()];
  }
}

interface ShareRow {
  collection_id: string;
  owner_workspace_id: string;
  can_read: boolean;
  can_create: boolean;
  can_update: boolean;
  can_delete: boolean;
}

const LOAD_SHARES_SQL = `
  SELECT collection_id::text      AS collection_id,
         owner_workspace_id::text AS owner_workspace_id,
         can_read,
         can_create,
         can_update,
         can_delete
    FROM core.resource_shares
   WHERE grantee_workspace_id = $1
   ORDER BY collection_id
`;

/** Reads every share granted *to* this workspace. One indexed query per request. */
export async function loadReachableSet(
  db: Queryable,
  workspaceId: number,
): Promise<ReachableSet> {
  const result = await db.query<ShareRow>(LOAD_SHARES_SQL, [workspaceId]);
  return new ReachableSet(
    workspaceId,
    result.rows.map((row) => ({
      collectionId: toWorkspaceId(row.collection_id),
      ownerWorkspaceId: toWorkspaceId(row.owner_workspace_id),
      canRead: row.can_read,
      canCreate: row.can_create,
      canUpdate: row.can_update,
      canDelete: row.can_delete,
    })),
  );
}

/** A resource addressed by key within a workspace. */
export interface KeyedResource extends OwnedResource {
  key: string;
}

/**
 * Resolves a key against everything a scope can reach — **own workspace first.**
 *
 * Per-workspace keys create exactly one ambiguity: Sales and Operations may both own a
 * collection called `customers`, and if Operations has shared theirs into Sales, the key
 * `customers` now matches two rows for a caller in Sales. Your own always wins. Anything
 * else would let a share silently redirect a caller's existing collection to somebody
 * else's data by being granted — a change nobody in Sales made, or would see.
 *
 * It lives here, taking a plain array, so that every lookup-by-key in the codebase
 * resolves the ambiguity identically. `MetadataCache.get` and the agent `PermissionSet`
 * both go through it; if either re-implemented the two passes they could disagree, and a
 * permission check that resolved a different collection than the read it authorises is
 * the worst possible way to be wrong.
 */
export function resolveByKey<T extends KeyedResource>(
  reachable: ReachableSet,
  items: readonly T[],
  key: string,
): T | undefined {
  let shared: T | undefined;

  for (const item of items) {
    if (item.key !== key) continue;
    if (reachable.owns(item)) return item;
    // Remember the first reachable share, but keep looking for one we own.
    shared ??= reachable.includes(item) ? item : undefined;
  }

  return shared;
}
