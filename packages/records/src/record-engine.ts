/**
 * RecordEngine (plan.md §16, lines 729-758).
 *
 * The one door to dynamic record data. Browser, agents and workflows all come through
 * here, which is what makes "never give agents raw SQL" (line 756) enforceable rather
 * than aspirational: there is no other path to a `data.*` table.
 *
 * Performance shape follows §17. Reads are set-based — a page of records costs one
 * query for the rows plus at most one per relationship field and one for all file
 * fields, never one per row. Mutations return the changed row directly instead of
 * re-fetching it (line 776).
 */
import type { PoolClient } from 'pg';
import type { Logger } from '@bmscore/shared';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import {
  insertOutboxEvent,
  type EventPublisher,
  type RecordEventPayload,
  type RecordEventType,
} from '@bmscore/events';
import { InvalidFieldValueError, RecordNotFoundError, translateDatabaseError } from './errors.js';
import {
  DATA_SCHEMA,
  SYSTEM_COLUMNS,
  qualified,
  quoteIdent,
  relationshipTableName,
} from './identifiers.js';
import { coerceLinkIds, coerceScalarValue, hasColumn } from './field-types.js';
import { type MetadataCache, fieldByKey, labelField, loadCollections } from './metadata.js';
import {
  LIVE_ROWS,
  Params,
  ROW_ALIAS,
  SORT_VALUE_ALIAS,
  buildListStatement,
} from './query-builder.js';
import { encodeCursor } from './cursor.js';
import { writeAuditEvent, type MutationContext } from './audit.js';
import { boundQueryable, withTransaction } from './transaction.js';
import type { Queryable } from './metadata.js';
import type {
  AttachedFile,
  CollectionMetadata,
  DeletedRecordView,
  FieldMetadata,
  LinkedRecord,
  ListQuery,
  RecordPage,
  RecordValues,
  RecordView,
} from './types.js';

export interface RecordEngineOptions {
  connections: TenantConnectionManager;
  metadata: MetadataCache;
  logger?: Logger;
  /**
   * Where committed record events are relayed (plan.md §20 lines 900-906).
   *
   * Optional: the outbox row is written either way, so a RecordEngine built without a
   * publisher is still correct — its events simply wait for the reconciler instead of
   * being relayed immediately. That is what lets tests and one-shot scripts construct
   * one without standing up a queue.
   */
  eventPublisher?: EventPublisher;
}

/** An outbox row that has committed and is now safe to announce. */
interface CommittedEvent {
  id: number;
  eventType: RecordEventType;
  payload: RecordEventPayload;
}

/** One row as it comes back from Postgres, keyed by physical column name. */
type RawRow = Record<string, unknown>;

export class RecordEngine {
  private readonly connections: TenantConnectionManager;
  private readonly metadata: MetadataCache;
  private readonly logger?: Logger;
  private readonly eventPublisher?: EventPublisher;

  constructor(options: RecordEngineOptions) {
    this.connections = options.connections;
    this.metadata = options.metadata;
    this.logger = options.logger;
    this.eventPublisher = options.eventPublisher;
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async getRecord(
    scope: WorkspaceScope,
    collectionKey: string,
    recordId: string,
  ): Promise<RecordView> {
    const db = boundQueryable(this.connections, scope.runtime);
    const collection = await this.metadata.get(scope, db, collectionKey);
    assertRecordId(recordId);

    const result = await db.query<RawRow>(
      `SELECT ${projectionFor(collection, `${ROW_ALIAS}.`).join(', ')}
         FROM ${qualified(DATA_SCHEMA, collection.physicalTable)} ${ROW_ALIAS}
        WHERE ${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.id)} = $1
          AND ${LIVE_ROWS}`,
      [recordId],
    );

    const row = result.rows[0];
    if (!row) throw new RecordNotFoundError(recordId, collectionKey);

    const [view] = await this.hydrate(scope, db, collection, [row]);
    if (!view) throw new RecordNotFoundError(recordId, collectionKey);
    return view;
  }

  async listRecords(
    scope: WorkspaceScope,
    collectionKey: string,
    query: ListQuery,
  ): Promise<RecordPage> {
    const db = boundQueryable(this.connections, scope.runtime);
    const collection = await this.metadata.get(scope, db, collectionKey);

    const params = new Params();
    const { text } = buildListStatement(
      collection,
      query,
      params,
      projectionFor(collection, `${ROW_ALIAS}.`),
    );

    const result = await db.query<RawRow>(text, params.all);

    // One row beyond the page size was requested purely to detect the next page.
    const hasMore = result.rows.length > query.limit;
    const rows = hasMore ? result.rows.slice(0, query.limit) : result.rows;

    const records = await this.hydrate(scope, db, collection, rows);

    let nextCursor: string | null = null;
    if (hasMore) {
      const last = rows[rows.length - 1];
      if (last) {
        const sortValue = last[SORT_VALUE_ALIAS];
        nextCursor = encodeCursor({
          v: sortValue === null || sortValue === undefined ? null : String(sortValue),
          i: String(last[SYSTEM_COLUMNS.id]),
        });
      }
    }

    return { records, next_cursor: nextCursor, has_more: hasMore };
  }

  // -------------------------------------------------------------------------
  // Mutations
  // -------------------------------------------------------------------------

  async createRecord(
    scope: WorkspaceScope,
    collectionKey: string,
    values: RecordValues,
    context: MutationContext,
  ): Promise<RecordView> {
    const collection = await this.metadata.get(
      scope,
      boundQueryable(this.connections, scope.runtime),
      collectionKey,
    );
    const plan = this.planWrite(collection, values, { requireAllRequired: true });

    let event: CommittedEvent | undefined;

    const view = await this.withTranslatedErrors(collection, () =>
      withTransaction(this.connections, scope.runtime, async (client) => {
        const params = new Params();

        const columns = [
          quoteIdent(SYSTEM_COLUMNS.createdBy),
          quoteIdent(SYSTEM_COLUMNS.updatedBy),
          ...plan.columns.map((entry) => quoteIdent(entry.column)),
        ];
        const placeholders = [
          params.add(context.actor.id),
          params.add(context.actor.id),
          ...plan.columns.map((entry) => params.add(entry.value)),
        ];

        const inserted = await client.query<RawRow>(
          `INSERT INTO ${qualified(DATA_SCHEMA, collection.physicalTable)} (${columns.join(', ')})
         VALUES (${placeholders.join(', ')})
         RETURNING ${projectionFor(collection, '').join(', ')}`,
          params.all,
        );

        const row = inserted.rows[0];
        if (!row) throw new Error('INSERT returned no row');
        const recordId = String(row[SYSTEM_COLUMNS.id]);

        for (const link of plan.links) {
          await this.replaceLinks(scope, client, link.field, recordId, link.targetIds);
        }

        await writeAuditEvent(client, {
          workspaceId: scope.workspaceId,
          actor: context.actor,
          action: 'record.created',
          resourceType: 'record',
          resourceId: `${collectionKey}:${recordId}`,
          requestId: context.requestId,
          metadata: { collection: collectionKey, fields: Object.keys(values) },
        });

        event = await this.stageEvent(client, 'record.created', {
          collection: collectionKey,
          collection_id: collection.id,
          workspace_id: scope.workspaceId,
          record_id: recordId,
          actor: context.actor,
          fields: Object.keys(values),
        });

        return row;
      }),
    );

    await this.publishEvent(scope, event);

    const db = boundQueryable(this.connections, scope.runtime);
    const [hydrated] = await this.hydrate(scope, db, collection, [view]);
    if (!hydrated) throw new Error('could not hydrate the created record');
    return hydrated;
  }

  async updateRecord(
    scope: WorkspaceScope,
    collectionKey: string,
    recordId: string,
    values: RecordValues,
    context: MutationContext,
  ): Promise<RecordView> {
    assertRecordId(recordId);
    const collection = await this.metadata.get(
      scope,
      boundQueryable(this.connections, scope.runtime),
      collectionKey,
    );
    const plan = this.planWrite(collection, values, { requireAllRequired: false });

    let event: CommittedEvent | undefined;

    const row = await this.withTranslatedErrors(collection, () =>
      withTransaction(this.connections, scope.runtime, async (client) => {
        const params = new Params();

        const assignments = [
          `${quoteIdent(SYSTEM_COLUMNS.updatedAt)} = now()`,
          `${quoteIdent(SYSTEM_COLUMNS.updatedBy)} = ${params.add(context.actor.id)}`,
          ...plan.columns.map(
            (entry) => `${quoteIdent(entry.column)} = ${params.add(entry.value)}`,
          ),
        ];

        const updated = await client.query<RawRow>(
          `UPDATE ${qualified(DATA_SCHEMA, collection.physicalTable)}
            SET ${assignments.join(', ')}
          WHERE ${quoteIdent(SYSTEM_COLUMNS.id)} = ${params.add(recordId)}
            AND ${quoteIdent(SYSTEM_COLUMNS.deletedAt)} IS NULL
        RETURNING ${projectionFor(collection, '').join(', ')}`,
          params.all,
        );

        const result = updated.rows[0];
        if (!result) throw new RecordNotFoundError(recordId, collectionKey);

        for (const link of plan.links) {
          await this.replaceLinks(scope, client, link.field, recordId, link.targetIds);
        }

        await writeAuditEvent(client, {
          workspaceId: scope.workspaceId,
          actor: context.actor,
          action: 'record.updated',
          resourceType: 'record',
          resourceId: `${collectionKey}:${recordId}`,
          requestId: context.requestId,
          metadata: { collection: collectionKey, fields: Object.keys(values) },
        });

        event = await this.stageEvent(client, 'record.updated', {
          collection: collectionKey,
          collection_id: collection.id,
          workspace_id: scope.workspaceId,
          record_id: recordId,
          actor: context.actor,
          fields: Object.keys(values),
        });

        return result;
      }),
    );

    await this.publishEvent(scope, event);

    const db = boundQueryable(this.connections, scope.runtime);
    const [hydrated] = await this.hydrate(scope, db, collection, [row]);
    if (!hydrated) throw new Error('could not hydrate the updated record');
    return hydrated;
  }

  async deleteRecord(
    scope: WorkspaceScope,
    collectionKey: string,
    recordId: string,
    context: MutationContext,
  ): Promise<void> {
    assertRecordId(recordId);
    const collection = await this.metadata.get(
      scope,
      boundQueryable(this.connections, scope.runtime),
      collectionKey,
    );

    let event: CommittedEvent | undefined;

    await withTransaction(this.connections, scope.runtime, async (client) => {
      // A tombstone, not a `DELETE`. The row stays, its links stay, its files stay —
      // all of which is what makes `restoreRecord` able to give back the thing that
      // was deleted rather than an empty shell of it.
      //
      // `AND deleted_at IS NULL` is what makes deleting twice a 404 instead of a
      // silent success that moves the timestamp: the second caller is acting on a
      // record that is already gone, and should be told so.
      const deleted = await client.query(
        `UPDATE ${qualified(DATA_SCHEMA, collection.physicalTable)}
            SET ${quoteIdent(SYSTEM_COLUMNS.deletedAt)} = now()
          WHERE ${quoteIdent(SYSTEM_COLUMNS.id)} = $1
            AND ${quoteIdent(SYSTEM_COLUMNS.deletedAt)} IS NULL`,
        [recordId],
      );

      if (deleted.rowCount === 0) throw new RecordNotFoundError(recordId, collectionKey);

      await writeAuditEvent(client, {
        workspaceId: scope.workspaceId,
        actor: context.actor,
        action: 'record.deleted',
        resourceType: 'record',
        resourceId: `${collectionKey}:${recordId}`,
        requestId: context.requestId,
        metadata: { collection: collectionKey },
      });

      event = await this.stageEvent(client, 'record.deleted', {
        collection: collectionKey,
        collection_id: collection.id,
        workspace_id: scope.workspaceId,
        record_id: recordId,
        actor: context.actor,
      });
    });

    await this.publishEvent(scope, event);

    this.logger?.debug('record deleted', {
      tenant_id: scope.runtime.tenantId,
      collection_key: collectionKey,
      record_id: recordId,
    });
  }

  // -------------------------------------------------------------------------
  // Trash, restore and purge
  // -------------------------------------------------------------------------

  /**
   * The deleted records of one collection, newest deletion first.
   *
   * Deliberately not `listRecords` with a flag. That path runs `buildListStatement`,
   * which puts the live predicate in unconditionally — a version of it that could be
   * switched off is a version somebody eventually switches off by accident, on the
   * route that renders a customer's table. So the trash has a statement of its own, it
   * is the only statement in this file that selects tombstones, and it says so.
   *
   * No cursor: a trash bounded by a retention window is a page or two, and a keyset
   * over `deleted_at` would be pagination nobody scrolls.
   */
  async listDeletedRecords(
    scope: WorkspaceScope,
    collectionKey: string,
    limit = 100,
  ): Promise<DeletedRecordView[]> {
    const db = boundQueryable(this.connections, scope.runtime);
    const collection = await this.metadata.get(scope, db, collectionKey);

    const label = labelField(collection);
    const labelExpression = label
      ? `${ROW_ALIAS}.${quoteIdent(label.physicalColumn)}::text`
      : 'NULL::text';

    const result = await db.query<{ id: string; label: string | null; deleted_at: Date }>(
      `SELECT ${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.id)}::text AS id,
              ${labelExpression}                                  AS label,
              ${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.deletedAt)} AS deleted_at
         FROM ${qualified(DATA_SCHEMA, collection.physicalTable)} ${ROW_ALIAS}
        WHERE ${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.deletedAt)} IS NOT NULL
        ORDER BY ${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.deletedAt)} DESC,
                 ${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.id)} DESC
        LIMIT $1`,
      [limit],
    );

    return result.rows.map((row) => ({
      id: row.id,
      label: row.label,
      deleted_at: toIsoString(row.deleted_at),
    }));
  }

  /**
   * Clears a record's tombstone.
   *
   * Can fail on a unique field, and that is correct rather than unfortunate: the index
   * excludes tombstones, so a value this record was holding may have been taken by a
   * row created since. The failure surfaces through the same `DuplicateValueError`
   * translation an ordinary write would get, naming the field.
   */
  async restoreRecord(
    scope: WorkspaceScope,
    collectionKey: string,
    recordId: string,
    context: MutationContext,
  ): Promise<RecordView> {
    assertRecordId(recordId);
    const collection = await this.metadata.get(
      scope,
      boundQueryable(this.connections, scope.runtime),
      collectionKey,
    );

    const row = await this.withTranslatedErrors(collection, () =>
      withTransaction(this.connections, scope.runtime, async (client) => {
        const restored = await client.query<RawRow>(
          `UPDATE ${qualified(DATA_SCHEMA, collection.physicalTable)}
              SET ${quoteIdent(SYSTEM_COLUMNS.deletedAt)} = NULL,
                  ${quoteIdent(SYSTEM_COLUMNS.updatedAt)} = now(),
                  ${quoteIdent(SYSTEM_COLUMNS.updatedBy)} = $2
            WHERE ${quoteIdent(SYSTEM_COLUMNS.id)} = $1
              AND ${quoteIdent(SYSTEM_COLUMNS.deletedAt)} IS NOT NULL
          RETURNING ${projectionFor(collection, '').join(', ')}`,
          [recordId, context.actor.id],
        );

        const result = restored.rows[0];
        if (!result) throw new RecordNotFoundError(recordId, collectionKey);

        await writeAuditEvent(client, {
          workspaceId: scope.workspaceId,
          actor: context.actor,
          action: 'record.restored',
          resourceType: 'record',
          resourceId: `${collectionKey}:${recordId}`,
          requestId: context.requestId,
          metadata: { collection: collectionKey },
        });

        return result;
      }),
    );

    const db = boundQueryable(this.connections, scope.runtime);
    const [view] = await this.hydrate(scope, db, collection, [row]);
    if (!view) throw new RecordNotFoundError(recordId, collectionKey);
    return view;
  }

  /**
   * Deletes tombstoned rows for good, and returns how many went.
   *
   * `deleted_at < cutoff` and nothing else. There is no id parameter, because the only
   * caller is a sweep and giving it one would create a way to destroy a specific record
   * outside the retention window — the operation whose absence is the entire point of a
   * retention window.
   *
   * Links go with the rows through the junction tables' foreign keys, exactly as they
   * did when this was what `deleteRecord` did.
   */
  async purgeDeletedRecords(
    scope: WorkspaceScope,
    collectionKey: string,
    cutoff: Date,
  ): Promise<number> {
    const collection = await this.metadata.get(
      scope,
      boundQueryable(this.connections, scope.runtime),
      collectionKey,
    );

    return withTransaction(this.connections, scope.runtime, async (client) => {
      const purged = await client.query(
        `DELETE FROM ${qualified(DATA_SCHEMA, collection.physicalTable)}
          WHERE ${quoteIdent(SYSTEM_COLUMNS.deletedAt)} IS NOT NULL
            AND ${quoteIdent(SYSTEM_COLUMNS.deletedAt)} < $1`,
        [cutoff],
      );
      return purged.rowCount ?? 0;
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Writes the event to `core.outbox` on the caller's open transaction.
   *
   * This is the atomic half of plan.md line 898: the row and the event commit together
   * or neither does. Calling it anywhere other than inside the mutation's own
   * transaction would reintroduce exactly the failure the outbox exists to prevent —
   * a record that changed with no event, or an event for a change that rolled back.
   */
  private async stageEvent(
    client: PoolClient,
    eventType: RecordEventType,
    payload: RecordEventPayload,
  ): Promise<CommittedEvent> {
    const id = await insertOutboxEvent(client, { eventType, payload });
    return { id, eventType, payload };
  }

  /**
   * Relays a committed event to the queue. Never throws.
   *
   * Failure here is not an error the caller should see: the mutation already succeeded,
   * and the outbox row is still `pending`, so the reconciler will publish it (plan.md
   * §22). Rethrowing would turn a delivery hiccup into a failed write and invite the
   * caller to retry a mutation that already happened.
   *
   * It is awaited rather than left detached. The send is a few milliseconds in-region,
   * and awaiting means "the event reached the queue" is a fact by the time the API
   * responds instead of a race — which matters both for the acceptance scenario and for
   * a process that may be shut down immediately after replying.
   *
   * A successful send is then marked in the outbox. That second statement is not
   * bookkeeping for its own sake: without it every row stays `pending`, so the
   * reconciler republishes each event forever and `core.outbox` grows without bound.
   * SQS deduplication would hide the duplicates only inside its five-minute window,
   * which the slow sweep is deliberately outside of.
   */
  private async publishEvent(
    scope: WorkspaceScope,
    event: CommittedEvent | undefined,
  ): Promise<void> {
    if (!event || !this.eventPublisher) return;

    try {
      await this.eventPublisher.publish({
        type: 'record_event',
        tenantId: scope.runtime.tenantId,
        organisationId: scope.runtime.organisationId,
        eventId: event.id,
        eventType: event.eventType,
        payload: event.payload,
      });
    } catch (error) {
      this.logger?.warn('could not publish record event; left pending for the reconciler', {
        tenant_id: scope.runtime.tenantId,
        outbox_id: event.id,
        event_type: event.eventType,
        error,
      });
      return;
    }

    try {
      await this.connections.query(
        scope.runtime,
        `UPDATE core.outbox
            SET status = 'published', published_at = now()
          WHERE id = $1`,
        [event.id],
      );
    } catch (error) {
      // The event is already on the queue; failing to record that is recoverable on its
      // own, because the reconciler republishing it is safe — every consumer is
      // idempotent (plan.md line 936).
      this.logger?.warn('published record event but could not mark it published', {
        tenant_id: scope.runtime.tenantId,
        outbox_id: event.id,
        error,
      });
    }
  }

  /**
   * Validates a write and splits it into column assignments and link replacements.
   *
   * Unknown keys are rejected rather than ignored: silently dropping a field the caller
   * believed it was setting is the kind of bug that surfaces as lost data days later.
   */
  private planWrite(
    collection: CollectionMetadata,
    values: RecordValues,
    options: { requireAllRequired: boolean },
  ): {
    columns: { column: string; value: unknown }[];
    links: { field: FieldMetadata; targetIds: string[] }[];
  } {
    const columns: { column: string; value: unknown }[] = [];
    const links: { field: FieldMetadata; targetIds: string[] }[] = [];

    for (const key of Object.keys(values)) {
      const field = fieldByKey(collection, key);
      if (!field) {
        throw new InvalidFieldValueError(key, `no such field on "${collection.key}"`);
      }

      if (field.fieldType === 'file') {
        // Files are attached through the files API, which owns the S3 object lifecycle
        // (presign → upload → complete). Accepting them here would mean two paths to
        // the same state and no place to reconcile the bytes.
        throw new InvalidFieldValueError(
          key,
          'file fields are set by uploading a file, not by writing the record',
        );
      }

      if (field.fieldType === 'relationship') {
        links.push({ field, targetIds: coerceLinkIds(field, values[key]) });
        continue;
      }

      columns.push({ column: field.physicalColumn, value: coerceScalarValue(field, values[key]) });
    }

    if (options.requireAllRequired) {
      for (const field of collection.fields) {
        if (!field.isRequired) continue;
        if (Object.prototype.hasOwnProperty.call(values, field.key)) continue;
        if (field.fieldType === 'file') continue;
        throw new InvalidFieldValueError(field.key, 'a value is required');
      }
    }

    return { columns, links };
  }

  /**
   * Runs a mutation, converting PostgreSQL integrity violations into AppErrors that
   * name the field responsible. Uniqueness can only be enforced by the database, so
   * this is the only place its rejection can be given a decent message.
   */
  private async withTranslatedErrors<T>(
    collection: CollectionMetadata,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw translateDatabaseError(error, (constraint) => {
        const match = /^uq_c\d+_f(\d+)$/.exec(constraint);
        if (!match) return undefined;
        const fieldId = Number(match[1]);
        return collection.fields.find((field) => field.id === fieldId)?.name;
      });
    }
  }

  /** Replaces a relationship field's whole link set for one source record. */
  private async replaceLinks(
    scope: WorkspaceScope,
    client: PoolClient,
    field: FieldMetadata,
    sourceId: string,
    targetIds: readonly string[],
  ): Promise<void> {
    const junction = qualified(DATA_SCHEMA, relationshipTableName(field.id));

    if (targetIds.length > 0) {
      // Verify the targets exist before linking. The foreign key would catch it too,
      // but as an opaque constraint violation rather than a message naming the field.
      const target = await this.targetCollection(scope, client, field);
      const found = await client.query<{ id: string }>(
        `SELECT id::text AS id FROM ${qualified(DATA_SCHEMA, target.physicalTable)} WHERE id = ANY($1)`,
        [targetIds],
      );
      if (found.rowCount !== targetIds.length) {
        const present = new Set(found.rows.map((row) => row.id));
        const missing = targetIds.filter((id) => !present.has(id));
        throw new InvalidFieldValueError(
          field.key,
          `no such record(s) in "${target.key}": ${missing.join(', ')}`,
        );
      }
    }

    // Set-based rather than a delete-all-then-reinsert loop (plan.md line 771): links
    // that are unchanged are never touched, so concurrent readers see no gap.
    await client.query(
      `DELETE FROM ${junction} WHERE source_record_id = $1 AND NOT (target_record_id = ANY($2))`,
      [sourceId, targetIds],
    );

    if (targetIds.length > 0) {
      await client.query(
        `INSERT INTO ${junction} (source_record_id, target_record_id)
         SELECT $1, unnest($2::bigint[])
         ON CONFLICT DO NOTHING`,
        [sourceId, targetIds],
      );
    }
  }

  /**
   * The collection a relationship field points at.
   *
   * Filtered to the caller's own workspace, matching where `SchemaManager` allowed the
   * relationship to be created in the first place. Given that, this is a tightening with
   * no behaviour change — but it means a row that somehow pointed elsewhere fails here,
   * loudly, instead of resolving.
   */
  private async targetCollection(
    scope: WorkspaceScope,
    db: Queryable,
    field: FieldMetadata,
  ): Promise<CollectionMetadata> {
    const all = await loadCollections(db, { workspaceId: scope.workspaceId });
    const target = all.find((candidate) => candidate.id === field.relatedCollectionId);
    if (!target) {
      throw new InvalidFieldValueError(field.key, 'its target collection no longer exists');
    }
    return target;
  }

  /**
   * Turns raw rows into RecordViews, resolving relationship and file values.
   *
   * Resolution is batched across the whole page: one query per relationship field and
   * one for every file field together, regardless of how many records came back.
   */
  private async hydrate(
    scope: WorkspaceScope,
    db: Queryable,
    collection: CollectionMetadata,
    rows: readonly RawRow[],
  ): Promise<RecordView[]> {
    if (rows.length === 0) return [];

    const ids = rows.map((row) => String(row[SYSTEM_COLUMNS.id]));

    const relationshipFields = collection.fields.filter(
      (field) => field.fieldType === 'relationship',
    );
    const fileFields = collection.fields.filter((field) => field.fieldType === 'file');

    const [linksByField, filesByField] = await Promise.all([
      this.loadLinks(scope, db, relationshipFields, ids),
      this.loadFiles(db, fileFields, ids),
    ]);

    return rows.map((row) => {
      const id = String(row[SYSTEM_COLUMNS.id]);
      const fields: RecordView['fields'] = {};

      for (const field of collection.fields) {
        if (field.fieldType === 'relationship') {
          fields[field.key] = linksByField.get(field.id)?.get(id) ?? [];
          continue;
        }
        if (field.fieldType === 'file') {
          fields[field.key] = filesByField.get(field.id)?.get(id) ?? [];
          continue;
        }
        fields[field.key] = normaliseScalar(field, row[field.physicalColumn]);
      }

      return {
        id,
        created_at: toIsoString(row[SYSTEM_COLUMNS.createdAt]),
        updated_at: toIsoString(row[SYSTEM_COLUMNS.updatedAt]),
        created_by: (row[SYSTEM_COLUMNS.createdBy] as string | null) ?? null,
        updated_by: (row[SYSTEM_COLUMNS.updatedBy] as string | null) ?? null,
        fields,
      };
    });
  }

  private async loadLinks(
    scope: WorkspaceScope,
    db: Queryable,
    fields: readonly FieldMetadata[],
    recordIds: readonly string[],
  ): Promise<Map<number, Map<string, LinkedRecord[]>>> {
    const byField = new Map<number, Map<string, LinkedRecord[]>>();
    if (fields.length === 0) return byField;

    const collections = await this.metadata.list(scope, db);

    for (const field of fields) {
      const target = collections.find((candidate) => candidate.id === field.relatedCollectionId);
      if (!target) {
        // This fails *open* — the field renders as an empty list rather than throwing —
        // which is right for a link whose target was legitimately removed, and dangerous
        // for anything else. It cannot happen for a workspace reason: `SchemaManager`
        // only ever lets a relationship point inside the caller's own workspace, and
        // `scope` covers that plus shares. So reaching here means a dangling
        // `related_collection_id`, which is worth a line in the log rather than silence.
        this.logger?.warn('relationship target is not reachable; rendering no links', {
          tenant_id: scope.runtime.tenantId,
          workspace_id: scope.workspaceId,
          field_key: field.key,
          related_collection_id: field.relatedCollectionId,
        });
        continue;
      }

      // The label is a convention, not a column every collection has — fall back to
      // NULL and let the UI show the id.
      const label = labelField(target);
      const labelExpression = label
        ? `tgt.${quoteIdent(label.physicalColumn)}::text`
        : 'NULL::text';

      const result = await db.query<{ source_id: string; target_id: string; label: string | null }>(
        `SELECT j.source_record_id::text AS source_id,
                j.target_record_id::text AS target_id,
                ${labelExpression}       AS label
           FROM ${qualified(DATA_SCHEMA, relationshipTableName(field.id))} j
           JOIN ${qualified(DATA_SCHEMA, target.physicalTable)} tgt
             ON tgt.id = j.target_record_id
            AND tgt.${quoteIdent(SYSTEM_COLUMNS.deletedAt)} IS NULL
          WHERE j.source_record_id = ANY($1)
          ORDER BY j.created_at, j.target_record_id`,
        [recordIds],
      );

      const bySource = new Map<string, LinkedRecord[]>();
      for (const row of result.rows) {
        const list = bySource.get(row.source_id) ?? [];
        list.push({ id: row.target_id, label: row.label });
        bySource.set(row.source_id, list);
      }
      byField.set(field.id, bySource);
    }

    return byField;
  }

  private async loadFiles(
    db: Queryable,
    fields: readonly FieldMetadata[],
    recordIds: readonly string[],
  ): Promise<Map<number, Map<string, AttachedFile[]>>> {
    const byField = new Map<number, Map<string, AttachedFile[]>>();
    if (fields.length === 0) return byField;

    const result = await db.query<{
      id: string;
      field_id: string;
      record_id: string;
      file_name: string;
      content_type: string | null;
      size_bytes: string | null;
      status: string;
    }>(
      `SELECT id::text        AS id,
              field_id::text  AS field_id,
              record_id::text AS record_id,
              file_name,
              content_type,
              size_bytes::text AS size_bytes,
              status
         FROM core.file_objects
        WHERE record_id = ANY($1)
          AND field_id  = ANY($2)
          AND status = 'uploaded'
        ORDER BY created_at, id`,
      [recordIds, fields.map((field) => field.id)],
    );

    for (const row of result.rows) {
      const fieldId = Number(row.field_id);
      const byRecord = byField.get(fieldId) ?? new Map<string, AttachedFile[]>();
      const list = byRecord.get(row.record_id) ?? [];
      list.push({
        id: row.id,
        file_name: row.file_name,
        content_type: row.content_type,
        size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
        status: row.status,
      });
      byRecord.set(row.record_id, list);
      byField.set(fieldId, byRecord);
    }

    return byField;
  }
}

// ---------------------------------------------------------------------------
// Projection and value normalisation
// ---------------------------------------------------------------------------

/**
 * The explicit select list for a collection.
 *
 * Explicit rather than `t.*` for one reason that matters: `DATE` columns. node-postgres
 * parses them into a JS `Date` at *local* midnight, so a date written as 2025-03-01
 * reads back as the 28th of February in any timezone west of UTC. Casting to text in
 * SQL sidesteps the parser entirely. `TIMESTAMPTZ` has no such problem — it names an
 * absolute instant, so the round trip through `Date` is exact.
 *
 * `prefix` is `"t."` for SELECTs and empty for RETURNING, which has no table alias.
 */
export function projectionFor(collection: CollectionMetadata, prefix: string): string[] {
  const columns = [
    `${prefix}${quoteIdent(SYSTEM_COLUMNS.id)}::text AS ${quoteIdent(SYSTEM_COLUMNS.id)}`,
    `${prefix}${quoteIdent(SYSTEM_COLUMNS.createdAt)}`,
    `${prefix}${quoteIdent(SYSTEM_COLUMNS.updatedAt)}`,
    `${prefix}${quoteIdent(SYSTEM_COLUMNS.createdBy)}`,
    `${prefix}${quoteIdent(SYSTEM_COLUMNS.updatedBy)}`,
  ];

  for (const field of collection.fields) {
    if (!hasColumn(field)) continue;
    const reference = `${prefix}${quoteIdent(field.physicalColumn)}`;
    columns.push(
      field.fieldType === 'date'
        ? `${reference}::text AS ${quoteIdent(field.physicalColumn)}`
        : reference,
    );
  }

  return columns;
}

function normaliseScalar(field: FieldMetadata, raw: unknown): string | number | boolean | null {
  if (raw === null || raw === undefined) return null;

  switch (field.fieldType) {
    case 'number':
      // NUMERIC arrives as a string so no precision is lost in transit; the API surface
      // is JSON, which has one number type, so convert at the boundary.
      return typeof raw === 'number' ? raw : Number(raw);
    case 'datetime':
      return toIsoString(raw);
    case 'boolean':
      return Boolean(raw);
    default:
      return typeof raw === 'string' ? raw : String(raw);
  }
}

function toIsoString(raw: unknown): string {
  if (raw instanceof Date) return raw.toISOString();
  return String(raw);
}

/** Record ids are bigints; anything else is a client bug, not a lookup miss. */
function assertRecordId(recordId: string): void {
  if (!/^\d+$/.test(recordId)) {
    throw new InvalidFieldValueError('id', 'record ids are positive integers');
  }
}
