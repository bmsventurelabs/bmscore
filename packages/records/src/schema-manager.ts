/**
 * SchemaManager (plan.md §15, lines 692-726).
 *
 * Turns a user's "add a Vehicles collection with Registration, Mileage and Status"
 * into real PostgreSQL DDL: `data.collection_12` with `field_101 text`,
 * `field_102 numeric`, `field_103 text`. The user's words become rows in
 * `core.collections` / `core.fields`; only generated identifiers reach the SQL.
 *
 * Two invariants hold everywhere in this file:
 *
 *   - DDL and the matching metadata rows commit together (line 713). PostgreSQL's
 *     transactional DDL makes this possible; the one place it cannot reach —
 *     `CREATE INDEX CONCURRENTLY`, which is forbidden inside a transaction block — is
 *     handled explicitly in `createUniqueIndexConcurrently` below.
 *   - Renames touch `name` only (lines 715-721). `key`, `physical_table` and
 *     `physical_column` are immutable for the life of the object.
 *
 * Agents never call this. plan.md line 723: "Agents may not call SchemaManager in MVP."
 */
import type { PoolClient } from 'pg';
import type { Logger } from '@bmscore/shared';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import {
  CollectionInUseError,
  CollectionNotFoundError,
  FieldNotFoundError,
  InvalidFieldValueError,
  RelationshipTargetNotFoundError,
} from './errors.js';
import {
  DATA_SCHEMA,
  collectionTableName,
  fieldColumnName,
  filePlaceholderName,
  qualified,
  quoteIdent,
  relationshipTableName,
  relationshipTargetIndexName,
  slugify,
  uniqueIndexName,
  uniqueKey,
} from './identifiers.js';
import { allowsUniqueIndex, columnTypeFor, storageOf } from './field-types.js';
import { type MetadataCache, fieldByKey, loadCollections } from './metadata.js';
import { writeAuditEvent, type MutationContext } from './audit.js';
import { boundQueryable, withTransaction } from './transaction.js';
import {
  DEFAULT_VIEW_KEY,
  DEFAULT_VIEW_NAME,
  type CollectionMetadata,
  type CreateCollectionInput,
  type FieldMetadata,
  type NewFieldInput,
  type RenameInput,
  type ViewMetadata,
} from './types.js';

export interface SchemaManagerOptions {
  connections: TenantConnectionManager;
  metadata: MetadataCache;
  logger?: Logger;
}

/** Why a managed index exists — `core.managed_indexes.reason` (plan.md §18). */
type IndexReason = 'unique_field' | 'relationship_target';

/**
 * Schema changes, scoped to a workspace.
 *
 * One rule governs every method here, and it is worth stating once because the two halves
 * differ: **metadata reads follow shares; DDL follows ownership.**
 *
 * `listCollections` and `getCollection` go through `MetadataCache`, so they show a
 * collection shared in from another workspace — you need its fields to render its
 * records. Everything that changes a schema loads collections filtered to
 * `scope.workspaceId` instead, so a share can never be used to add a field to, rename or
 * drop somebody else's collection. Sharing grants access to *records*; the shape of the
 * collection stays the owning workspace's business.
 */
export class SchemaManager {
  private readonly connections: TenantConnectionManager;
  private readonly metadata: MetadataCache;
  private readonly logger?: Logger;

  constructor(options: SchemaManagerOptions) {
    this.connections = options.connections;
    this.metadata = options.metadata;
    this.logger = options.logger;
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async listCollections(scope: WorkspaceScope): Promise<CollectionMetadata[]> {
    return this.metadata.list(scope, boundQueryable(this.connections, scope.runtime));
  }

  async getCollection(scope: WorkspaceScope, collectionKey: string): Promise<CollectionMetadata> {
    return this.metadata.get(scope, boundQueryable(this.connections, scope.runtime), collectionKey);
  }

  // -------------------------------------------------------------------------
  // Collections
  // -------------------------------------------------------------------------

  async createCollection(
    scope: WorkspaceScope,
    input: CreateCollectionInput,
    context: MutationContext,
  ): Promise<CollectionMetadata> {
    const created = await withTransaction(this.connections, scope.runtime, async (client) => {
      // Own workspace only, twice over. Keys are unique per workspace, so allocating
      // against the whole tenant would suffix `customers_2` onto a workspace that has no
      // `customers`; and a collection may only ever be created in the workspace the
      // caller is in.
      const existing = await loadCollections(client, { workspaceId: scope.workspaceId });
      const takenKeys = new Set(existing.map((collection) => collection.key));

      const key = uniqueKey(slugify(input.name), takenKeys);
      const id = await nextId(client, 'core.collections');
      const physicalTable = collectionTableName(id);

      await client.query(
        `INSERT INTO core.collections (id, workspace_id, key, name, description, physical_table)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, scope.workspaceId, key, input.name, input.description ?? null, physicalTable],
      );

      // The five system columns every collection carries. They are fixed, so their
      // names are literals here rather than generated.
      await client.query(
        `CREATE TABLE ${qualified(DATA_SCHEMA, physicalTable)} (
           id          BIGSERIAL PRIMARY KEY,
           created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
           updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
           created_by  TEXT,
           updated_by  TEXT
         )`,
      );

      const collection: CollectionMetadata = {
        id,
        workspaceId: scope.workspaceId,
        key,
        name: input.name,
        description: input.description ?? null,
        physicalTable,
        isSystem: false,
        fields: [],
      };

      // Self-referencing relationships are legal, so the collection being created has
      // to be visible to its own fields.
      const lookup = [...existing, collection];

      for (const [index, field] of input.fields.entries()) {
        const added = await this.addFieldInTransaction(client, collection, lookup, field, index);
        collection.fields.push(added);
      }

      await writeAuditEvent(client, {
        workspaceId: scope.workspaceId,
        actor: context.actor,
        action: 'collection.created',
        resourceType: 'collection',
        resourceId: key,
        requestId: context.requestId,
        metadata: {
          name: input.name,
          physical_table: physicalTable,
          fields: collection.fields.length,
        },
      });

      return collection;
    });

    this.metadata.invalidate(scope.runtime.tenantId);
    this.logger?.info('collection created', {
      tenant_id: scope.runtime.tenantId,
      organisation_id: scope.runtime.organisationId,
      collection_key: created.key,
      physical_table: created.physicalTable,
    });

    // Unique fields on a brand-new (therefore empty) collection get their indexes
    // inside the transaction above, so nothing is left to do here.
    return created;
  }

  async renameCollection(
    scope: WorkspaceScope,
    collectionKey: string,
    input: RenameInput,
    context: MutationContext,
  ): Promise<CollectionMetadata> {
    await withTransaction(this.connections, scope.runtime, async (client) => {
      const collection = await this.requireCollection(client, scope, collectionKey);

      await client.query(
        `UPDATE core.collections
            SET name        = COALESCE($2, name),
                description = CASE WHEN $3::boolean THEN $4 ELSE description END,
                updated_at  = now()
          WHERE id = $1`,
        [
          collection.id,
          input.name ?? null,
          input.description !== undefined,
          input.description ?? null,
        ],
      );

      await writeAuditEvent(client, {
        workspaceId: scope.workspaceId,
        actor: context.actor,
        action: 'collection.renamed',
        resourceType: 'collection',
        resourceId: collectionKey,
        requestId: context.requestId,
        metadata: { name: input.name },
      });
    });

    this.metadata.invalidate(scope.runtime.tenantId);
    return this.getCollection(scope, collectionKey);
  }

  async deleteCollection(
    scope: WorkspaceScope,
    collectionKey: string,
    context: MutationContext,
  ): Promise<void> {
    await withTransaction(this.connections, scope.runtime, async (client) => {
      const all = await loadCollections(client, { workspaceId: scope.workspaceId });
      const collection = all.find((candidate) => candidate.key === collectionKey);
      if (!collection) throw new CollectionNotFoundError(collectionKey);

      // Another collection linking here would lose its links silently. Make the user
      // remove that field first rather than destroying data they cannot see from here.
      const referencedBy = all
        .filter((candidate) => candidate.id !== collection.id)
        .flatMap((candidate) =>
          candidate.fields
            .filter(
              (field) =>
                field.fieldType === 'relationship' && field.relatedCollectionId === collection.id,
            )
            .map((field) => `${candidate.key}.${field.key}`),
        );

      if (referencedBy.length > 0) {
        throw new CollectionInUseError(collectionKey, referencedBy);
      }

      // Junction tables this collection owns are separate objects; drop them first so
      // the collection table itself can go without CASCADE.
      for (const field of collection.fields) {
        if (field.fieldType === 'relationship') {
          await client.query(
            `DROP TABLE IF EXISTS ${qualified(DATA_SCHEMA, relationshipTableName(field.id))}`,
          );
        }
      }

      await client.query(`DROP TABLE ${qualified(DATA_SCHEMA, collection.physicalTable)}`);

      // Cascades to core.fields, core.managed_indexes and core.file_objects rows.
      // The S3 objects those file rows pointed at are left behind — there is no
      // storage reclamation in the MVP, and inventing one here would put an AWS
      // dependency inside a database transaction.
      await client.query(`DELETE FROM core.collections WHERE id = $1`, [collection.id]);

      await writeAuditEvent(client, {
        workspaceId: scope.workspaceId,
        actor: context.actor,
        action: 'collection.deleted',
        resourceType: 'collection',
        resourceId: collectionKey,
        requestId: context.requestId,
        metadata: { physical_table: collection.physicalTable },
      });
    });

    this.metadata.invalidate(scope.runtime.tenantId);
    this.logger?.info('collection deleted', {
      tenant_id: scope.runtime.tenantId,
      organisation_id: scope.runtime.organisationId,
      collection_key: collectionKey,
    });
  }

  // -------------------------------------------------------------------------
  // Views
  // -------------------------------------------------------------------------

  /**
   * Creates the default grid view for a collection (plan.md §13, line 603).
   *
   * `core.views` has existed since migration 0001 with nothing writing to it. MVP has
   * no view editor, so exactly one view per collection is all that is needed — but the
   * row has to exist for a collection to be describable as "collections, fields, views"
   * the way plan.md line 2542 requires of an installed template.
   *
   * Repeatable by construction: `UNIQUE (collection_id, key)` turns a second call into
   * a read of the row the first call wrote, which is what lets a retried template
   * install pass back over it harmlessly.
   */
  async createDefaultView(
    scope: WorkspaceScope,
    collectionKey: string,
    context: MutationContext,
  ): Promise<ViewMetadata> {
    return withTransaction(this.connections, scope.runtime, async (client) => {
      const collection = await this.requireCollection(client, scope, collectionKey);

      const inserted = await client.query<ViewRow>(
        `INSERT INTO core.views (collection_id, key, name, view_type, definition)
         VALUES ($1, $2, $3, 'grid', '{}'::jsonb)
         ON CONFLICT (collection_id, key) DO NOTHING
         RETURNING id, collection_id, key, name, view_type`,
        [collection.id, DEFAULT_VIEW_KEY, DEFAULT_VIEW_NAME],
      );

      // `DO NOTHING` returns no rows on conflict, so an existing view reads back here.
      if (inserted.rowCount === 0) {
        const existing = await client.query<ViewRow>(
          `SELECT id, collection_id, key, name, view_type
             FROM core.views
            WHERE collection_id = $1 AND key = $2`,
          [collection.id, DEFAULT_VIEW_KEY],
        );
        return toViewMetadata(existing.rows[0]);
      }

      await writeAuditEvent(client, {
        workspaceId: scope.workspaceId,
        actor: context.actor,
        action: 'view.created',
        resourceType: 'view',
        resourceId: `${collectionKey}.${DEFAULT_VIEW_KEY}`,
        requestId: context.requestId,
        metadata: { name: DEFAULT_VIEW_NAME, view_type: 'grid' },
      });

      return toViewMetadata(inserted.rows[0]);
    });
  }

  // -------------------------------------------------------------------------
  // Fields
  // -------------------------------------------------------------------------

  async addField(
    scope: WorkspaceScope,
    collectionKey: string,
    input: NewFieldInput,
    context: MutationContext,
  ): Promise<FieldMetadata> {
    const { field, collection, needsConcurrentIndex } = await withTransaction(
      this.connections,
      scope.runtime,
      async (client) => {
        const all = await loadCollections(client, { workspaceId: scope.workspaceId });
        const target = all.find((candidate) => candidate.key === collectionKey);
        if (!target) throw new CollectionNotFoundError(collectionKey);

        const populated = await tableHasRows(client, target.physicalTable);
        const position =
          target.fields.reduce((highest, existing) => Math.max(highest, existing.position), -1) + 1;

        const added = await this.addFieldInTransaction(client, target, all, input, position, {
          // A unique index on a populated table must be built outside this
          // transaction; defer it and report back.
          deferUniqueIndex: populated,
        });

        await writeAuditEvent(client, {
          workspaceId: scope.workspaceId,
          actor: context.actor,
          action: 'field.created',
          resourceType: 'field',
          resourceId: `${collectionKey}.${added.key}`,
          requestId: context.requestId,
          metadata: { type: added.fieldType, physical_column: added.physicalColumn },
        });

        return {
          field: added,
          collection: target,
          needsConcurrentIndex: populated && added.isUnique && allowsUniqueIndex(added.fieldType),
        };
      },
    );

    this.metadata.invalidate(scope.runtime.tenantId);

    if (needsConcurrentIndex) {
      await this.createUniqueIndexConcurrently(scope, collection, field);
    }

    return field;
  }

  async renameField(
    scope: WorkspaceScope,
    collectionKey: string,
    fieldKey: string,
    input: RenameInput,
    context: MutationContext,
  ): Promise<FieldMetadata> {
    await withTransaction(this.connections, scope.runtime, async (client) => {
      const collection = await this.requireCollection(client, scope, collectionKey);
      const field = fieldByKey(collection, fieldKey);
      if (!field) throw new FieldNotFoundError(fieldKey, collectionKey);

      await client.query(
        `UPDATE core.fields SET name = COALESCE($2, name), updated_at = now() WHERE id = $1`,
        [field.id, input.name ?? null],
      );

      await writeAuditEvent(client, {
        workspaceId: scope.workspaceId,
        actor: context.actor,
        action: 'field.renamed',
        resourceType: 'field',
        resourceId: `${collectionKey}.${fieldKey}`,
        requestId: context.requestId,
        metadata: { name: input.name },
      });
    });

    this.metadata.invalidate(scope.runtime.tenantId);
    const refreshed = await this.getCollection(scope, collectionKey);
    const field = fieldByKey(refreshed, fieldKey);
    if (!field) throw new FieldNotFoundError(fieldKey, collectionKey);
    return field;
  }

  async deleteField(
    scope: WorkspaceScope,
    collectionKey: string,
    fieldKey: string,
    context: MutationContext,
  ): Promise<void> {
    await withTransaction(this.connections, scope.runtime, async (client) => {
      const collection = await this.requireCollection(client, scope, collectionKey);
      const field = fieldByKey(collection, fieldKey);
      if (!field) throw new FieldNotFoundError(fieldKey, collectionKey);

      switch (storageOf(field.fieldType)) {
        case 'column': {
          // Dropping the column drops its indexes with it; the managed_indexes rows go
          // when the field row does, via ON DELETE CASCADE.
          await client.query(
            `ALTER TABLE ${qualified(DATA_SCHEMA, collection.physicalTable)}
               DROP COLUMN ${quoteIdent(field.physicalColumn)}`,
          );
          break;
        }
        case 'sidecar': {
          if (field.fieldType === 'relationship') {
            await client.query(
              `DROP TABLE IF EXISTS ${qualified(DATA_SCHEMA, relationshipTableName(field.id))}`,
            );
          }
          // `file` owns no object of its own; its core.file_objects rows cascade.
          break;
        }
      }

      await client.query(`DELETE FROM core.fields WHERE id = $1`, [field.id]);

      await writeAuditEvent(client, {
        workspaceId: scope.workspaceId,
        actor: context.actor,
        action: 'field.deleted',
        resourceType: 'field',
        resourceId: `${collectionKey}.${fieldKey}`,
        requestId: context.requestId,
        metadata: { type: field.fieldType },
      });
    });

    this.metadata.invalidate(scope.runtime.tenantId);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async requireCollection(
    client: PoolClient,
    scope: WorkspaceScope,
    collectionKey: string,
  ): Promise<CollectionMetadata> {
    const all = await loadCollections(client, { workspaceId: scope.workspaceId });
    const found = all.find((candidate) => candidate.key === collectionKey);
    if (!found) throw new CollectionNotFoundError(collectionKey);
    return found;
  }

  /**
   * Creates one field: its physical storage, its metadata row and any index it earns.
   *
   * `lookup` is the set of collections a relationship may point at — passed in rather
   * than re-read so a collection being created can reference itself.
   *
   * **It is always the caller's own workspace, never a shared collection**, and that is
   * a deliberate limitation rather than an oversight. A relationship field builds a
   * junction table with hard `ON DELETE CASCADE` foreign keys between two `data.*`
   * tables, and `loadLinks` reads the *target's* label column to render a link. A share
   * is a revocable grant; a foreign key is not. Allowing a relationship across a share
   * would mean revoking that share leaves Sales holding a cascading FK into a table it
   * can no longer see, with label resolution still working — that is, it would make
   * "revoking a share revokes access" false.
   */
  private async addFieldInTransaction(
    client: PoolClient,
    collection: CollectionMetadata,
    lookup: readonly CollectionMetadata[],
    input: NewFieldInput,
    position: number,
    options: { deferUniqueIndex?: boolean } = {},
  ): Promise<FieldMetadata> {
    const takenKeys = new Set(collection.fields.map((field) => field.key));
    const key = uniqueKey(slugify(input.name), takenKeys);
    const id = await nextId(client, 'core.fields');

    if (input.type === 'single_select') {
      const choices = input.options.choices ?? [];
      if (choices.length === 0) {
        throw new InvalidFieldValueError(key, 'a single_select field needs at least one choice');
      }
    }

    let relatedCollectionId: number | null = null;
    let physicalColumn: string;
    /**
     * Managed-index rows are collected here and written after the field row, because
     * `core.managed_indexes.field_id` references it. The index DDL itself still runs
     * where it belongs — only the bookkeeping is deferred.
     */
    let pendingIndex: Parameters<typeof recordManagedIndex>[1] | null = null;

    switch (input.type) {
      case 'relationship': {
        if (!input.relatedCollection) {
          throw new RelationshipTargetNotFoundError('(none supplied)');
        }
        const target = lookup.find((candidate) => candidate.key === input.relatedCollection);
        if (!target) throw new RelationshipTargetNotFoundError(input.relatedCollection);

        relatedCollectionId = target.id;
        physicalColumn = relationshipTableName(id);

        // Many-to-many: a link is a row, not a column. Both sides cascade, so deleting
        // either record removes the link rather than leaving a dangling reference.
        await client.query(
          `CREATE TABLE ${qualified(DATA_SCHEMA, physicalColumn)} (
             source_record_id BIGINT NOT NULL
               REFERENCES ${qualified(DATA_SCHEMA, collection.physicalTable)}(id) ON DELETE CASCADE,
             target_record_id BIGINT NOT NULL
               REFERENCES ${qualified(DATA_SCHEMA, target.physicalTable)}(id) ON DELETE CASCADE,
             created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
             PRIMARY KEY (source_record_id, target_record_id)
           )`,
        );

        // The primary key already serves source→target lookups; this covers the
        // reverse direction (plan.md §18, "relationship fields" are auto-indexed).
        const indexName = relationshipTargetIndexName(id);
        await client.query(
          `CREATE INDEX ${quoteIdent(indexName)}
             ON ${qualified(DATA_SCHEMA, physicalColumn)} (target_record_id)`,
        );
        pendingIndex = {
          collectionId: collection.id,
          fieldId: id,
          indexName,
          definition: `CREATE INDEX ${indexName} ON ${DATA_SCHEMA}.${physicalColumn} (target_record_id)`,
          reason: 'relationship_target',
          status: 'active',
        };
        break;
      }

      case 'file': {
        // No physical object: values are core.file_objects rows keyed by field_id.
        physicalColumn = filePlaceholderName(id);
        break;
      }

      default: {
        physicalColumn = fieldColumnName(id);
        await client.query(
          `ALTER TABLE ${qualified(DATA_SCHEMA, collection.physicalTable)}
             ADD COLUMN ${quoteIdent(physicalColumn)} ${columnTypeFor(input.type)}`,
        );
        break;
      }
    }

    await client.query(
      `INSERT INTO core.fields
         (id, collection_id, key, name, field_type, physical_column,
          is_required, is_unique, options, related_collection_id, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
      [
        id,
        collection.id,
        key,
        input.name,
        input.type,
        physicalColumn,
        input.required,
        input.unique,
        JSON.stringify(input.options),
        relatedCollectionId,
        position,
      ],
    );

    if (pendingIndex) await recordManagedIndex(client, pendingIndex);

    const field: FieldMetadata = {
      id,
      collectionId: collection.id,
      key,
      name: input.name,
      fieldType: input.type,
      physicalColumn,
      isRequired: input.required,
      isUnique: input.unique,
      options: input.options,
      relatedCollectionId,
      position,
    };

    if (field.isUnique && allowsUniqueIndex(field.fieldType) && !options.deferUniqueIndex) {
      await this.createUniqueIndexInTransaction(client, collection, field);
    }

    return field;
  }

  private async createUniqueIndexInTransaction(
    client: PoolClient,
    collection: CollectionMetadata,
    field: FieldMetadata,
  ): Promise<void> {
    const indexName = uniqueIndexName(collection.id, field.id);
    const statement = uniqueIndexStatement(collection, field, indexName, false);

    await client.query(statement);
    await recordManagedIndex(client, {
      collectionId: collection.id,
      fieldId: field.id,
      indexName,
      definition: statement,
      reason: 'unique_field',
      status: 'active',
    });
  }

  /**
   * Builds a unique index on a collection that already has rows.
   *
   * `CREATE INDEX CONCURRENTLY` cannot run inside a transaction block, so this happens
   * after the column add has committed — which means it can fail on its own, leaving
   * behind the INVALID index PostgreSQL keeps when a concurrent build aborts. That
   * leftover would block a retry with a duplicate-name error and, worse, would sit in
   * the catalogue looking like a working index, so it is dropped explicitly here.
   */
  private async createUniqueIndexConcurrently(
    scope: WorkspaceScope,
    collection: CollectionMetadata,
    field: FieldMetadata,
  ): Promise<void> {
    const db = boundQueryable(this.connections, scope.runtime);
    const indexName = uniqueIndexName(collection.id, field.id);
    const statement = uniqueIndexStatement(collection, field, indexName, true);

    await db.query(
      `INSERT INTO core.managed_indexes
         (collection_id, field_id, index_name, definition, reason, status)
       VALUES ($1, $2, $3, $4, $5, 'building')
       ON CONFLICT (index_name) DO UPDATE SET status = 'building', definition = EXCLUDED.definition`,
      [collection.id, field.id, indexName, statement, 'unique_field'],
    );

    try {
      await db.query(statement);
      await db.query(`UPDATE core.managed_indexes SET status = 'active' WHERE index_name = $1`, [
        indexName,
      ]);
    } catch (error) {
      await db
        .query(`DROP INDEX CONCURRENTLY IF EXISTS ${qualified(DATA_SCHEMA, indexName)}`)
        .catch(() => undefined);
      await db
        .query(`UPDATE core.managed_indexes SET status = 'failed' WHERE index_name = $1`, [
          indexName,
        ])
        .catch(() => undefined);

      this.logger?.warn('concurrent unique index build failed', {
        tenant_id: scope.runtime.tenantId,
        collection_key: collection.key,
        field_key: field.key,
        error,
      });
      throw error;
    }
  }
}

/**
 * Partial so the constraint applies to real values only: an optional unique field must
 * still allow many empty rows, and `UNIQUE` alone would treat every NULL as distinct
 * anyway — being explicit documents the intent.
 */
function uniqueIndexStatement(
  collection: CollectionMetadata,
  field: FieldMetadata,
  indexName: string,
  concurrently: boolean,
): string {
  const column = quoteIdent(field.physicalColumn);
  return (
    `CREATE UNIQUE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}${quoteIdent(indexName)}` +
    ` ON ${qualified(DATA_SCHEMA, collection.physicalTable)} (${column})` +
    ` WHERE ${column} IS NOT NULL`
  );
}

async function recordManagedIndex(
  client: PoolClient,
  entry: {
    collectionId: number;
    fieldId: number;
    indexName: string;
    definition: string;
    reason: IndexReason;
    status: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO core.managed_indexes
       (collection_id, field_id, index_name, definition, reason, status)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (index_name) DO UPDATE
       SET status = EXCLUDED.status, definition = EXCLUDED.definition`,
    [
      entry.collectionId,
      entry.fieldId,
      entry.indexName,
      entry.definition,
      entry.reason,
      entry.status,
    ],
  );
}

/**
 * Reserves the next id before the row exists.
 *
 * `physical_table` and `physical_column` are NOT NULL UNIQUE and are derived from the
 * id, so the id has to be known at INSERT time. `pg_get_serial_sequence` finds the
 * sequence by column rather than by assuming the `_id_seq` naming convention.
 */
async function nextId(
  client: PoolClient,
  table: 'core.collections' | 'core.fields',
): Promise<number> {
  const result = await client.query<{ id: string }>(
    `SELECT nextval(pg_get_serial_sequence($1, 'id')) AS id`,
    [table],
  );
  const raw = result.rows[0]?.id;
  if (!raw) throw new Error(`Could not reserve an id for ${table}`);

  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Unusable id reserved for ${table}: ${raw}`);
  }
  return id;
}

/** Raw `core.views` shape, before the camelCase mapping every caller sees. */
interface ViewRow {
  id: string;
  collection_id: string;
  key: string;
  name: string;
  view_type: string;
}

function toViewMetadata(row: ViewRow | undefined): ViewMetadata {
  if (!row) throw new Error('core.views row disappeared between insert and read');
  return {
    id: Number(row.id),
    collectionId: Number(row.collection_id),
    key: row.key,
    name: row.name,
    viewType: row.view_type,
  };
}

async function tableHasRows(client: PoolClient, physicalTable: string): Promise<boolean> {
  const result = await client.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ${qualified(DATA_SCHEMA, physicalTable)} LIMIT 1) AS present`,
  );
  return result.rows[0]?.present ?? false;
}
