/**
 * FileService — the lifecycle of one uploaded file (plan.md §19).
 *
 *     request upload  →  row written as `pending`, presigned PUT returned
 *     browser PUTs bytes straight to S3
 *     complete        →  S3 is asked whether the object is really there;
 *                        only then does the row become `uploaded` and attach
 *                        to a record
 *
 * The `pending` step is what keeps the two stores honest. A row is written before the
 * bytes exist so an abandoned upload leaves a traceable record rather than an orphaned
 * object, and `complete` verifies against S3 rather than trusting the client — without
 * that check any caller could attach a file it never uploaded, and the size and content
 * type would be whatever it claimed.
 *
 * RecordEngine deliberately refuses to write file fields, so this is the only path.
 */
import { randomUUID } from 'node:crypto';
import { BadRequestError, ConflictError, NotFoundError, type Logger } from '@bmscore/shared';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import {
  type MetadataCache,
  boundQueryable,
  fieldByKey,
  withTransaction,
  writeAuditEvent,
  type Actor,
  type MutationContext,
} from '@bmscore/records';
import { S3ObjectStore, type ObjectStore } from './storage.js';

export interface FileServiceOptions {
  connections: TenantConnectionManager;
  metadata: MetadataCache;
  store?: ObjectStore;
  logger?: Logger;
  /** Refuse uploads larger than this. Defaults to 100 MiB. */
  maxSizeBytes?: number;
}

export interface RequestUploadInput {
  collectionKey: string;
  fieldKey: string;
  fileName: string;
  contentType?: string;
  /** Optional: attach on completion instead of at request time. */
  recordId?: string;
}

export interface UploadTicket {
  file_id: string;
  upload_url: string;
  s3_key: string;
}

export interface FileRecord {
  id: string;
  file_name: string;
  content_type: string | null;
  size_bytes: number | null;
  status: string;
  record_id: string | null;
}

const DEFAULT_MAX_SIZE_BYTES = 100 * 1024 * 1024;

export class FileService {
  private readonly connections: TenantConnectionManager;
  private readonly metadata: MetadataCache;
  private readonly store: ObjectStore;
  private readonly logger?: Logger;
  private readonly maxSizeBytes: number;

  constructor(options: FileServiceOptions) {
    this.connections = options.connections;
    this.metadata = options.metadata;
    this.store = options.store ?? new S3ObjectStore();
    this.logger = options.logger;
    this.maxSizeBytes = options.maxSizeBytes ?? DEFAULT_MAX_SIZE_BYTES;
  }

  async requestUpload(
    scope: WorkspaceScope,
    input: RequestUploadInput,
    context: MutationContext,
  ): Promise<UploadTicket> {
    const db = boundQueryable(this.connections, scope.runtime);
    const collection = await this.metadata.get(scope, db, input.collectionKey);

    const field = fieldByKey(collection, input.fieldKey);
    if (!field) {
      throw new NotFoundError(
        `Field "${input.fieldKey}" does not exist on "${input.collectionKey}"`,
      );
    }
    if (field.fieldType !== 'file') {
      throw new BadRequestError(`Field "${input.fieldKey}" is not a file field`);
    }

    // The key is generated, never supplied. A caller-chosen key could collide with
    // another record's file or escape the collection's prefix entirely.
    const s3Key = [
      'collections',
      String(collection.id),
      'fields',
      String(field.id),
      randomUUID(),
      safeFileName(input.fileName),
    ].join('/');

    const inserted = await db.query<{ id: string }>(
      `INSERT INTO core.file_objects
         (s3_key, workspace_id, file_name, content_type, collection_id, field_id,
        record_id, uploaded_by, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
       RETURNING id::text AS id`,
      [
        s3Key,
        scope.workspaceId,
        input.fileName,
        input.contentType ?? null,
        collection.id,
        field.id,
        input.recordId ?? null,
        context.actor.id,
      ],
    );

    const fileId = inserted.rows[0]?.id;
    if (!fileId) throw new Error('file_objects INSERT returned no row');

    const uploadUrl = await this.store.presignUpload(scope.runtime.bucketName, s3Key, input.contentType);

    this.logger?.debug('upload ticket issued', {
      tenant_id: scope.runtime.tenantId,
      organisation_id: scope.runtime.organisationId,
      collection_key: collection.key,
      file_id: fileId,
    });

    return { file_id: fileId, upload_url: uploadUrl, s3_key: s3Key };
  }

  /**
   * Confirms an upload landed and attaches it to a record.
   *
   * Size and content type are read back from S3 rather than taken from the caller, so
   * the metadata always describes the object that actually exists.
   */
  async completeUpload(
    scope: WorkspaceScope,
    fileId: string,
    recordId: string,
    context: MutationContext,
  ): Promise<FileRecord> {
    assertId(fileId, 'file id');
    assertId(recordId, 'record id');

    const db = boundQueryable(this.connections, scope.runtime);
    const existing = await this.loadFile(scope, fileId);

    if (existing.status === 'uploaded' && existing.record_id === recordId) {
      // Re-completing the same upload is a no-op rather than an error: a browser retry
      // after a dropped response must not fail.
      return toFileRecord(existing);
    }

    const object = await this.store.head(scope.runtime.bucketName, existing.s3_key);
    if (!object) {
      throw new ConflictError('The file has not finished uploading');
    }
    if (object.sizeBytes > this.maxSizeBytes) {
      await this.store.remove(scope.runtime.bucketName, existing.s3_key);
      await db.query(`DELETE FROM core.file_objects WHERE id = $1 AND workspace_id = $2`, [
        fileId,
        scope.workspaceId,
      ]);
      throw new BadRequestError(`File exceeds the ${formatBytes(this.maxSizeBytes)} limit`);
    }

    return withTransaction(this.connections, scope.runtime, async (client) => {
      const updated = await client.query<FileRow>(
        `UPDATE core.file_objects
            SET status = 'uploaded',
                record_id = $2,
                size_bytes = $3,
                content_type = COALESCE($4, content_type),
                checksum = $5
          WHERE id = $1 AND workspace_id = $6
        RETURNING id::text AS id, file_name, content_type,
                  size_bytes::text AS size_bytes, status,
                  record_id::text AS record_id, s3_key`,
        [
          fileId,
          recordId,
          object.sizeBytes,
          object.contentType,
          object.checksum,
          // Redundant today — `loadFile` above already scoped this id — and kept anyway,
          // so that every statement reaching `core.file_objects` carries the predicate
          // and none of them depends on a caller having checked first.
          scope.workspaceId,
        ],
      );

      const row = updated.rows[0];
      if (!row) throw new NotFoundError('File not found');

      await writeAuditEvent(client, {
        workspaceId: scope.workspaceId,
        actor: context.actor,
        action: 'record.updated',
        resourceType: 'record',
        resourceId: `file:${fileId}`,
        requestId: context.requestId,
        metadata: { file_name: row.file_name, size_bytes: object.sizeBytes, record_id: recordId },
      });

      return toFileRecord(row);
    });
  }

  async getDownloadUrl(scope: WorkspaceScope, fileId: string): Promise<string> {
    assertId(fileId, 'file id');
    const file = await this.loadFile(scope, fileId);
    if (file.status !== 'uploaded') {
      throw new ConflictError('The file has not finished uploading');
    }
    return this.store.presignDownload(scope.runtime.bucketName, file.s3_key, file.file_name);
  }

  /** Removes both the row and the object. Detaching a file is deleting it. */
  async deleteFile(
    scope: WorkspaceScope,
    fileId: string,
    context: MutationContext,
  ): Promise<void> {
    assertId(fileId, 'file id');
    const file = await this.loadFile(scope, fileId);

    const db = boundQueryable(this.connections, scope.runtime);
    await db.query(`DELETE FROM core.file_objects WHERE id = $1 AND workspace_id = $2`, [
        fileId,
        scope.workspaceId,
      ]);

    // Row first, object second. If this throws, the bytes are orphaned but no record
    // points at them; the other order would leave a row promising a missing file.
    await this.store.remove(scope.runtime.bucketName, file.s3_key);

    this.logger?.info('file deleted', {
      tenant_id: scope.runtime.tenantId,
      file_id: fileId,
      actor_id: context.actor.id,
    });
  }

  /**
   * One file, by id, within the scope.
   *
   * A file id is a tenant-wide `BIGSERIAL` and every route reaches a file by id alone,
   * so this predicate is the only thing standing between a guessed id and another
   * workspace's upload. It refuses as "not found" rather than "forbidden" — the same
   * non-enumeration reasoning used for collections.
   */
  private async loadFile(
    scope: WorkspaceScope,
    fileId: string,
  ): Promise<FileRow & { s3_key: string }> {
    const db = boundQueryable(this.connections, scope.runtime);
    const result = await db.query<FileRow>(
      `SELECT id::text AS id, file_name, content_type, size_bytes::text AS size_bytes,
              status, record_id::text AS record_id, s3_key
         FROM core.file_objects
        WHERE id = $1 AND workspace_id = $2`,
      [fileId, scope.workspaceId],
    );

    const row = result.rows[0];
    if (!row) throw new NotFoundError('File not found');
    return row;
  }
}

interface FileRow {
  id: string;
  file_name: string;
  content_type: string | null;
  size_bytes: string | null;
  status: string;
  record_id: string | null;
  s3_key: string;
}

function toFileRecord(row: FileRow): FileRecord {
  return {
    id: row.id,
    file_name: row.file_name,
    content_type: row.content_type,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
    status: row.status,
    record_id: row.record_id,
  };
}

/**
 * Keeps the original name recognisable in the S3 key while removing anything that
 * could change the key's structure — path separators above all.
 */
function safeFileName(fileName: string): string {
  const cleaned = fileName
    .replace(/[^\w.-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._]+/, '')
    .slice(-120);
  return cleaned.length > 0 ? cleaned : 'file';
}

/** Reports the limit in whatever unit states it exactly — "0 MiB" helps nobody. */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${String(Math.floor(bytes / 1024 / 1024))} MiB`;
  if (bytes >= 1024) return `${String(Math.floor(bytes / 1024))} KiB`;
  return `${String(bytes)} bytes`;
}

function assertId(value: string, label: string): void {
  if (!/^\d+$/.test(value)) {
    throw new BadRequestError(`Invalid ${label}`);
  }
}

export type { Actor };
