/**
 * Collection and field metadata: loading, shaping and caching.
 *
 * plan.md §17 (lines 780-788) asks for collection/field metadata to be cached with a
 * short TTL and invalidated after a schema change. Every record operation needs this
 * metadata — it is what turns a field key into a physical column — so without a cache
 * each CRUD call would cost an extra round trip.
 *
 * The whole tenant's metadata loads in one query rather than one collection at a time:
 * a tenant has tens of collections, not thousands, and one round trip beats N.
 */
import { LRUCache } from 'lru-cache';
import { numberEnv } from '@bmscore/shared';
import type { QueryResult, QueryResultRow } from 'pg';
import { resolveByKey, type WorkspaceScope } from '@bmscore/workspaces';
import { CollectionNotFoundError } from './errors.js';
import { FieldOptionsSchema, FieldTypeSchema } from './types.js';
import type { CollectionMetadata, FieldMetadata } from './types.js';

/** Anything that can run a parameterised query — a pooled client, or the manager. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

interface MetadataRow {
  collection_id: string;
  workspace_id: string;
  collection_key: string;
  collection_name: string;
  description: string | null;
  physical_table: string;
  is_system: boolean;
  collection_deleted_at: Date | null;
  field_id: string | null;
  field_key: string | null;
  field_name: string | null;
  field_type: string | null;
  physical_column: string | null;
  is_required: boolean | null;
  is_unique: boolean | null;
  options: unknown;
  related_collection_id: string | null;
  position: number | null;
  field_deleted_at: Date | null;
}

const SELECT_LIST = `
  SELECT c.id                    AS collection_id,
         c.workspace_id          AS workspace_id,
         c.key                   AS collection_key,
         c.name                  AS collection_name,
         c.description,
         c.physical_table,
         c.is_system,
         c.deleted_at            AS collection_deleted_at,
         f.id                    AS field_id,
         f.key                   AS field_key,
         f.name                  AS field_name,
         f.field_type,
         f.physical_column,
         f.is_required,
         f.is_unique,
         f.options,
         f.related_collection_id,
         f.position,
         f.deleted_at            AS field_deleted_at
    FROM core.collections c`;

/**
 * Builds the metadata query.
 *
 * This used to be two literal constants, the second produced from the first by a string
 * replacement on the JOIN line. Soft delete broke that: there are now two independent
 * predicates on two different tables, and splicing a `WHERE` into a string that may
 * already need one is how a query silently stops meaning what it says.
 *
 * ## The field predicate is in the JOIN, and that is not a style choice
 *
 * `LEFT JOIN core.fields f ... WHERE f.deleted_at IS NULL` reads correctly and is
 * wrong. For a collection whose *only* field has been deleted, the join produces one
 * row carrying that field's timestamp, the `WHERE` discards it, and the collection
 * disappears from metadata entirely — no fields, no collection, no error. The table
 * would still be there; nothing could see it.
 *
 * In the JOIN condition the same predicate drops the field and keeps the collection,
 * which is what "the field is in the trash" is supposed to mean. This is the shape
 * `decisions.md` §3 warns about — a predicate that is correct for a single-table query
 * and wrong for a joined one — and it is why the two live in separate parameters here
 * instead of one list of conditions.
 */
function loadSql(options: { byWorkspace: boolean; includeDeleted: boolean }): string {
  const fieldPredicate = options.includeDeleted ? '' : ' AND f.deleted_at IS NULL';
  const conditions: string[] = [];

  if (!options.includeDeleted) conditions.push('c.deleted_at IS NULL');
  if (options.byWorkspace) conditions.push('c.workspace_id = $1');

  return (
    `${SELECT_LIST}
    LEFT JOIN core.fields f ON f.collection_id = c.id${fieldPredicate}` +
    (conditions.length > 0 ? `\n   WHERE ${conditions.join(' AND ')}` : '') +
    '\n   ORDER BY c.id, f.position, f.id'
  );
}

/**
 * Postgres returns int8 as a string to avoid silent precision loss. Collection and
 * field ids feed straight into generated SQL identifiers, so they must be real safe
 * integers before they go anywhere near one.
 */
function toId(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Unexpected identifier value from the tenant database: ${value}`);
  }
  return parsed;
}

export interface LoadCollectionsOptions {
  /** Restrict to one workspace. Omit to load the whole tenant, as the cache does. */
  workspaceId?: number;
  /**
   * Include tombstoned collections and fields, carrying their `deletedAt`.
   *
   * Only the trash and the purge sweep pass this. Every ordinary read leaves it off,
   * which is what makes "deleted" mean invisible rather than merely flagged — a caller
   * that has to remember to filter is a caller that will one day forget.
   */
  includeDeleted?: boolean;
}

/**
 * Loads collection metadata.
 *
 * The unfiltered form is what `MetadataCache` stores: one query for the whole tenant,
 * filtered per scope on the way out. The filtered form exists for the transactional
 * paths in `SchemaManager`, which need a consistent read inside their own transaction
 * and only ever care about one workspace.
 */
export async function loadCollections(
  db: Queryable,
  options: LoadCollectionsOptions = {},
): Promise<CollectionMetadata[]> {
  const text = loadSql({
    byWorkspace: options.workspaceId !== undefined,
    includeDeleted: options.includeDeleted === true,
  });

  const result =
    options.workspaceId === undefined
      ? await db.query<MetadataRow>(text)
      : await db.query<MetadataRow>(text, [options.workspaceId]);

  const byId = new Map<number, CollectionMetadata>();
  for (const row of result.rows) {
    const collectionId = toId(row.collection_id);

    let collection = byId.get(collectionId);
    if (!collection) {
      collection = {
        id: collectionId,
        workspaceId: toId(row.workspace_id),
        key: row.collection_key,
        name: row.collection_name,
        description: row.description,
        physicalTable: row.physical_table,
        isSystem: row.is_system,
        deletedAt: row.collection_deleted_at ?? null,
        fields: [],
      };
      byId.set(collectionId, collection);
    }

    // LEFT JOIN: a collection with no fields yet produces one all-null field half.
    if (row.field_id === null) continue;

    collection.fields.push(toFieldMetadata(row, collectionId));
  }

  return [...byId.values()];
}

function toFieldMetadata(row: MetadataRow, collectionId: number): FieldMetadata {
  return {
    id: toId(row.field_id ?? ''),
    collectionId,
    key: row.field_key ?? '',
    name: row.field_name ?? '',
    // A field type the running code does not know about means the database is ahead of
    // the deployment. Failing here is right: silently dropping the field would let a
    // record write clear a column the caller never mentioned.
    fieldType: FieldTypeSchema.parse(row.field_type),
    physicalColumn: row.physical_column ?? '',
    isRequired: row.is_required ?? false,
    isUnique: row.is_unique ?? false,
    options: FieldOptionsSchema.parse(row.options ?? {}),
    relatedCollectionId:
      row.related_collection_id === null ? null : toId(row.related_collection_id),
    position: row.position ?? 0,
    deletedAt: row.field_deleted_at ?? null,
  };
}

export interface MetadataCacheOptions {
  /** How long a tenant's metadata may be served without re-reading it. */
  ttlMs?: number;
  /** Maximum tenants held at once. */
  maxTenants?: number;
}

/**
 * Per-tenant metadata cache.
 *
 * ## Cached per tenant, read per workspace
 *
 * The cache key stays `runtime.tenantId` and the stored value stays the *whole* tenant's
 * collections; only lookup is workspace-aware. Keying per workspace was considered and
 * rejected on three counts: `lru-cache` cannot delete by prefix without iterating, and
 * `invalidate` runs after every schema change; a share and a relationship target both
 * cross workspaces, so a per-workspace key would need the same cross-workspace fan-out
 * on invalidate to stay correct, buying nothing; and an organisation with five
 * workspaces would become five loads and five TTL timers where one query over tens of
 * collections does today.
 *
 * Whole-tenant invalidation is therefore correct rather than merely convenient, and the
 * single shared instance behind SchemaManager, RecordEngine and FileService keeps working
 * unchanged.
 *
 * ## Filtering is memoised on the identity of the cached array
 *
 * `get` and `getById` used to be linear scans of the whole tenant on every record
 * operation. The per-scope view is now built once into two maps and hung off a
 * `WeakMap` keyed on the *array instance*. Loading after an invalidate produces a new
 * array, so the memo invalidates itself with nothing to remember — and the scans become
 * map lookups on the way past.
 */
export class MetadataCache {
  private readonly cache: LRUCache<string, CollectionMetadata[]>;
  private readonly pending = new Map<string, Promise<CollectionMetadata[]>>();

  /**
   * Per-scope views over a cached array. Keyed by array identity, so a reload discards
   * every view derived from the previous one automatically.
   */
  private readonly scoped = new WeakMap<CollectionMetadata[], Map<number, ScopedIndex>>();

  constructor(options: MetadataCacheOptions = {}) {
    this.cache = new LRUCache<string, CollectionMetadata[]>({
      max: options.maxTenants ?? numberEnv('RECORDS_METADATA_MAX_TENANTS', 500),
      ttl: options.ttlMs ?? numberEnv('RECORDS_METADATA_TTL_MS', 30_000),
      updateAgeOnGet: false,
    });
  }

  /** Every collection in the tenant, cached. Callers get the scoped view, not this. */
  private async all(scope: WorkspaceScope, db: Queryable): Promise<CollectionMetadata[]> {
    const tenantId = scope.runtime.tenantId;

    const cached = this.cache.get(tenantId);
    if (cached) return cached;

    // Concurrent cold reads for the same tenant share one load.
    const inFlight = this.pending.get(tenantId);
    if (inFlight) return inFlight;

    const load = loadCollections(db)
      .then((collections) => {
        this.cache.set(tenantId, collections);
        return collections;
      })
      .finally(() => {
        this.pending.delete(tenantId);
      });

    this.pending.set(tenantId, load);
    return load;
  }

  private async index(scope: WorkspaceScope, db: Queryable): Promise<ScopedIndex> {
    const all = await this.all(scope, db);

    let byWorkspace = this.scoped.get(all);
    if (!byWorkspace) {
      byWorkspace = new Map<number, ScopedIndex>();
      this.scoped.set(all, byWorkspace);
    }

    let index = byWorkspace.get(scope.workspaceId);
    if (!index) {
      index = buildScopedIndex(scope, all);
      byWorkspace.set(scope.workspaceId, index);
    }
    return index;
  }

  /**
   * The collections this scope can see: its own, plus anything shared into it.
   *
   * Never the whole tenant. A caller that wants that is asking an organisation-level
   * question and should say so explicitly with `loadCollections`.
   */
  async list(scope: WorkspaceScope, db: Queryable): Promise<CollectionMetadata[]> {
    return (await this.index(scope, db)).visible;
  }

  /**
   * Resolves a key within the scope, own workspace winning over any share.
   *
   * Throws `CollectionNotFoundError` — not `ForbiddenError` — when the collection exists
   * in the tenant but is not reachable here. Distinguishing the two would let a member of
   * one workspace enumerate the others by asking for keys one at a time, which is the
   * same reasoning `ControlPlaneTenantRuntimeResolver` gives for its generic denial.
   */
  async get(
    scope: WorkspaceScope,
    db: Queryable,
    collectionKey: string,
  ): Promise<CollectionMetadata> {
    const found = (await this.index(scope, db)).byKey.get(collectionKey);
    if (!found) throw new CollectionNotFoundError(collectionKey);
    return found;
  }

  /** As `get`, by id. Unreachable ids are indistinguishable from absent ones. */
  async getById(
    scope: WorkspaceScope,
    db: Queryable,
    collectionId: number,
  ): Promise<CollectionMetadata> {
    const found = (await this.index(scope, db)).byId.get(collectionId);
    if (!found) throw new CollectionNotFoundError(String(collectionId));
    return found;
  }

  /** Call after every successful schema mutation (plan.md line 776). */
  invalidate(tenantId: string): void {
    this.cache.delete(tenantId);
  }

  clear(): void {
    this.cache.clear();
  }
}

/** One workspace's view of a tenant's collections. */
interface ScopedIndex {
  visible: CollectionMetadata[];
  byKey: Map<string, CollectionMetadata>;
  byId: Map<number, CollectionMetadata>;
}

function buildScopedIndex(scope: WorkspaceScope, all: CollectionMetadata[]): ScopedIndex {
  const reachable = all.filter((collection) => scope.reachable.includes(collection));

  // Keys are resolved through the shared helper so that this and the agent PermissionSet
  // cannot disagree about which `customers` a caller in Sales means.
  const byKey = new Map<string, CollectionMetadata>();
  for (const key of new Set(reachable.map((collection) => collection.key))) {
    const resolved = resolveByKey(scope.reachable, reachable, key);
    if (resolved) byKey.set(key, resolved);
  }

  /**
   * The listing is **one collection per key** — exactly what `get` can resolve.
   *
   * A scope can reach two collections with the same key: its own, and one shared in from
   * another workspace. Both are genuinely reachable, but only one is *addressable*, since
   * every route and every agent tool names a collection by key. Listing both would
   * advertise a collection nobody can open, and hand any UI keyed on `key` a duplicate.
   * So the loser of `resolveByKey` — always the shared one — is omitted here, and its
   * records stay reachable through the key that does resolve.
   */
  const visible = reachable.filter((collection) => byKey.get(collection.key) === collection);

  // By id, though, everything reachable stays addressable: `getById` is reached from
  // relationship targets and file rows, which carry ids and never keys.
  const byId = new Map(reachable.map((collection) => [collection.id, collection]));

  return { visible, byKey, byId };
}

/** Finds a field by key, or throws. */
export function fieldByKey(
  collection: CollectionMetadata,
  fieldKey: string,
): FieldMetadata | undefined {
  return collection.fields.find((field) => field.key === fieldKey);
}

/**
 * The field used as a linked record's human-readable label.
 *
 * Convention rather than configuration: the first text-ish field by position. Airtable
 * calls this the primary field; making it implicit avoids a schema column and a
 * decision the user has no context to make when creating their first collection.
 */
export function labelField(collection: CollectionMetadata): FieldMetadata | undefined {
  return collection.fields.find(
    (field) => field.fieldType === 'text' || field.fieldType === 'single_select',
  );
}
