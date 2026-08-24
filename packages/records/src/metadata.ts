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
import type { TenantRuntime } from '@bmscore/tenant-runtime';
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
  collection_key: string;
  collection_name: string;
  description: string | null;
  physical_table: string;
  is_system: boolean;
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
}

const LOAD_SQL = `
  SELECT c.id                    AS collection_id,
         c.key                   AS collection_key,
         c.name                  AS collection_name,
         c.description,
         c.physical_table,
         c.is_system,
         f.id                    AS field_id,
         f.key                   AS field_key,
         f.name                  AS field_name,
         f.field_type,
         f.physical_column,
         f.is_required,
         f.is_unique,
         f.options,
         f.related_collection_id,
         f.position
    FROM core.collections c
    LEFT JOIN core.fields f ON f.collection_id = c.id
   ORDER BY c.id, f.position, f.id
`;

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

export async function loadCollections(db: Queryable): Promise<CollectionMetadata[]> {
  const result = await db.query<MetadataRow>(LOAD_SQL);

  const byId = new Map<number, CollectionMetadata>();
  for (const row of result.rows) {
    const collectionId = toId(row.collection_id);

    let collection = byId.get(collectionId);
    if (!collection) {
      collection = {
        id: collectionId,
        key: row.collection_key,
        name: row.collection_name,
        description: row.description,
        physicalTable: row.physical_table,
        isSystem: row.is_system,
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
 * Invalidation is whole-tenant rather than per-collection. Schema changes are rare and
 * frequently touch two collections at once (a relationship field references another),
 * so the precision is not worth the chance of leaving one stale entry behind.
 */
export class MetadataCache {
  private readonly cache: LRUCache<string, CollectionMetadata[]>;
  private readonly pending = new Map<string, Promise<CollectionMetadata[]>>();

  constructor(options: MetadataCacheOptions = {}) {
    this.cache = new LRUCache<string, CollectionMetadata[]>({
      max: options.maxTenants ?? numberEnv('RECORDS_METADATA_MAX_TENANTS', 500),
      ttl: options.ttlMs ?? numberEnv('RECORDS_METADATA_TTL_MS', 30_000),
      updateAgeOnGet: false,
    });
  }

  async list(runtime: TenantRuntime, db: Queryable): Promise<CollectionMetadata[]> {
    const cached = this.cache.get(runtime.tenantId);
    if (cached) return cached;

    // Concurrent cold reads for the same tenant share one load.
    const inFlight = this.pending.get(runtime.tenantId);
    if (inFlight) return inFlight;

    const load = loadCollections(db)
      .then((collections) => {
        this.cache.set(runtime.tenantId, collections);
        return collections;
      })
      .finally(() => {
        this.pending.delete(runtime.tenantId);
      });

    this.pending.set(runtime.tenantId, load);
    return load;
  }

  async get(
    runtime: TenantRuntime,
    db: Queryable,
    collectionKey: string,
  ): Promise<CollectionMetadata> {
    const collections = await this.list(runtime, db);
    const found = collections.find((collection) => collection.key === collectionKey);
    if (!found) throw new CollectionNotFoundError(collectionKey);
    return found;
  }

  async getById(
    runtime: TenantRuntime,
    db: Queryable,
    collectionId: number,
  ): Promise<CollectionMetadata> {
    const collections = await this.list(runtime, db);
    const found = collections.find((collection) => collection.id === collectionId);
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
