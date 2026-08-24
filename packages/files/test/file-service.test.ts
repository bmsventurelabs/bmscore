import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CreateCollectionSchema,
  MetadataCache,
  RecordEngine,
  SchemaManager,
  type Actor,
  type CollectionMetadata,
} from '@bmscore/records';
import { FileService } from '../src/file-service.js';
import { FakeObjectStore, createFileTestTenant, type FileTestTenant } from './harness.js';

const actor: Actor = { type: 'user', id: 'user_test' };
const context = { actor, requestId: 'req_test' };

let tenant: FileTestTenant;
let store: FakeObjectStore;
let files: FileService;
let records: RecordEngine;
let evidence: CollectionMetadata;
let recordId: string;

beforeAll(async () => {
  tenant = await createFileTestTenant();
  const metadata = new MetadataCache({ ttlMs: 1 });
  const schema = new SchemaManager({ connections: tenant.connections, metadata });
  records = new RecordEngine({ connections: tenant.connections, metadata });
  store = new FakeObjectStore();
  files = new FileService({ connections: tenant.connections, metadata, store });

  evidence = await schema.createCollection(
    tenant.runtime,
    CreateCollectionSchema.parse({
      name: 'Evidence',
      fields: [
        { name: 'Note', type: 'text' },
        { name: 'Photos', type: 'file' },
      ],
    }),
    context,
  );

  const created = await records.createRecord(
    tenant.runtime,
    evidence.key,
    { note: 'site visit' },
    context,
  );
  recordId = created.id;
}, 60_000);

afterAll(async () => {
  await tenant?.teardown();
});

describe('requestUpload', () => {
  it('writes a pending row and returns a presigned PUT into the tenant bucket', async () => {
    const ticket = await files.requestUpload(
      tenant.runtime,
      {
        collectionKey: evidence.key,
        fieldKey: 'photos',
        fileName: 'before.jpg',
        contentType: 'image/jpeg',
      },
      context,
    );

    expect(ticket.upload_url).toContain(tenant.runtime.bucketName);
    expect(store.presignedUploads.at(-1)?.bucket).toBe(tenant.runtime.bucketName);

    const row = await tenant.client.query<{ status: string; s3_key: string; field_id: string }>(
      `SELECT status, s3_key, field_id::text AS field_id FROM core.file_objects WHERE id = $1`,
      [ticket.file_id],
    );
    expect(row.rows[0]?.status).toBe('pending');
    expect(row.rows[0]?.s3_key).toBe(ticket.s3_key);
  });

  /** A caller-chosen key could collide with another record's file or escape the prefix. */
  it('generates the key and never lets a filename shape it', async () => {
    const ticket = await files.requestUpload(
      tenant.runtime,
      {
        collectionKey: evidence.key,
        fieldKey: 'photos',
        fileName: '../../../etc/passwd',
        contentType: 'text/plain',
      },
      context,
    );

    expect(ticket.s3_key).toMatch(/^collections\/\d+\/fields\/\d+\/[0-9a-f-]{36}\/[\w.-]+$/);
    expect(ticket.s3_key).not.toContain('..');
  });

  it('refuses a field that is not a file field', async () => {
    await expect(
      files.requestUpload(
        tenant.runtime,
        { collectionKey: evidence.key, fieldKey: 'note', fileName: 'x.txt' },
        context,
      ),
    ).rejects.toThrow(/not a file field/);
  });
});

describe('completeUpload', () => {
  it('refuses when the object is not actually in S3', async () => {
    const ticket = await files.requestUpload(
      tenant.runtime,
      { collectionKey: evidence.key, fieldKey: 'photos', fileName: 'ghost.jpg' },
      context,
    );

    // The browser never PUT anything.
    await expect(
      files.completeUpload(tenant.runtime, ticket.file_id, recordId, context),
    ).rejects.toThrow(/has not finished uploading/);
  });

  it('takes size and content type from S3, not from the caller', async () => {
    const ticket = await files.requestUpload(
      tenant.runtime,
      {
        collectionKey: evidence.key,
        fieldKey: 'photos',
        fileName: 'after.jpg',
        contentType: 'image/jpeg',
      },
      context,
    );
    store.put(ticket.s3_key, { sizeBytes: 4096, contentType: 'image/png', checksum: 'deadbeef' });

    const completed = await files.completeUpload(tenant.runtime, ticket.file_id, recordId, context);

    expect(completed.status).toBe('uploaded');
    expect(completed.size_bytes).toBe(4096);
    expect(completed.content_type).toBe('image/png');
    expect(completed.record_id).toBe(recordId);
  });

  it('is idempotent, so a retried request does not fail', async () => {
    const ticket = await files.requestUpload(
      tenant.runtime,
      { collectionKey: evidence.key, fieldKey: 'photos', fileName: 'retry.jpg' },
      context,
    );
    store.put(ticket.s3_key);

    const first = await files.completeUpload(tenant.runtime, ticket.file_id, recordId, context);
    const second = await files.completeUpload(tenant.runtime, ticket.file_id, recordId, context);
    expect(second).toEqual(first);
  });

  it('rejects and cleans up a file over the size limit', async () => {
    const limited = new FileService({
      connections: tenant.connections,
      metadata: new MetadataCache({ ttlMs: 1 }),
      store,
      maxSizeBytes: 1024,
    });

    const ticket = await limited.requestUpload(
      tenant.runtime,
      { collectionKey: evidence.key, fieldKey: 'photos', fileName: 'huge.bin' },
      context,
    );
    store.put(ticket.s3_key, { sizeBytes: 99_999 });

    await expect(
      limited.completeUpload(tenant.runtime, ticket.file_id, recordId, context),
    ).rejects.toThrow(/exceeds the 1 KiB limit/);

    expect(store.removed).toContain(ticket.s3_key);
    const row = await tenant.client.query(`SELECT 1 FROM core.file_objects WHERE id = $1`, [
      ticket.file_id,
    ]);
    expect(row.rowCount).toBe(0);
  });
});

describe('reading files back', () => {
  it('surfaces completed uploads as the record field value', async () => {
    const ticket = await files.requestUpload(
      tenant.runtime,
      { collectionKey: evidence.key, fieldKey: 'photos', fileName: 'visible.jpg' },
      context,
    );
    store.put(ticket.s3_key, { sizeBytes: 10 });
    await files.completeUpload(tenant.runtime, ticket.file_id, recordId, context);

    const record = await records.getRecord(tenant.runtime, evidence.key, recordId);
    const photos = record.fields['photos'] as { id: string; file_name: string }[];

    expect(photos.some((photo) => photo.id === ticket.file_id)).toBe(true);
    expect(photos.every((photo) => photo.file_name.length > 0)).toBe(true);
  });

  it('hides pending uploads from the record', async () => {
    const before = await records.getRecord(tenant.runtime, evidence.key, recordId);
    const beforeCount = (before.fields['photos'] as unknown[]).length;

    await files.requestUpload(
      tenant.runtime,
      { collectionKey: evidence.key, fieldKey: 'photos', fileName: 'pending.jpg', recordId },
      context,
    );

    const after = await records.getRecord(tenant.runtime, evidence.key, recordId);
    expect((after.fields['photos'] as unknown[]).length).toBe(beforeCount);
  });

  it('refuses a download URL until the upload completes', async () => {
    const ticket = await files.requestUpload(
      tenant.runtime,
      { collectionKey: evidence.key, fieldKey: 'photos', fileName: 'nope.jpg' },
      context,
    );

    await expect(files.getDownloadUrl(tenant.runtime, ticket.file_id)).rejects.toThrow(
      /has not finished uploading/,
    );

    store.put(ticket.s3_key);
    await files.completeUpload(tenant.runtime, ticket.file_id, recordId, context);
    await expect(files.getDownloadUrl(tenant.runtime, ticket.file_id)).resolves.toContain(
      'signature=get',
    );
  });
});

describe('deleteFile', () => {
  it('removes the row and the object', async () => {
    const ticket = await files.requestUpload(
      tenant.runtime,
      { collectionKey: evidence.key, fieldKey: 'photos', fileName: 'gone.jpg' },
      context,
    );
    store.put(ticket.s3_key);
    await files.completeUpload(tenant.runtime, ticket.file_id, recordId, context);

    await files.deleteFile(tenant.runtime, ticket.file_id, context);

    expect(store.removed).toContain(ticket.s3_key);
    const row = await tenant.client.query(`SELECT 1 FROM core.file_objects WHERE id = $1`, [
      ticket.file_id,
    ]);
    expect(row.rowCount).toBe(0);
  });
});
