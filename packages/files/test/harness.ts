/**
 * A migrated tenant database plus an in-memory object store.
 *
 * S3 itself is faked — `S3ObjectStore` is a thin wrapper over the SDK and testing it
 * would test AWS. What is worth testing is the state machine around it: that a row is
 * `pending` before the bytes exist, that `complete` refuses when the object is absent,
 * and that the metadata written is what S3 reported rather than what the caller
 * claimed. Those all need a real database and a controllable store.
 */
import { boundQueryable } from '@bmscore/records';
import { resolveSystemScope, type WorkspaceScope } from '@bmscore/workspaces';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { createLogger } from '@bmscore/shared';
import {
  SecretsManagerCredentialsProvider,
  TenantConnectionManager,
  runTenantMigrations,
} from '@bmscore/tenant-db';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { ObjectMetadata, ObjectStore } from '../src/storage.js';

const HOST = process.env.TEST_PG_HOST ?? 'localhost';
const PORT = Number(process.env.TEST_PG_PORT ?? '5432');
const USER = process.env.TEST_PG_USER ?? 'bmscore';
const PASSWORD = process.env.TEST_PG_PASSWORD ?? 'bmscore_local';
const MAINTENANCE_DB = process.env.TEST_PG_DATABASE ?? 'bmscore_dev';

/** Records what was asked of S3, and lets a test decide what is actually there. */
export class FakeObjectStore implements ObjectStore {
  readonly objects = new Map<string, ObjectMetadata>();
  readonly presignedUploads: { bucket: string; key: string; contentType: string | undefined }[] =
    [];
  readonly removed: string[] = [];

  presignUpload(bucket: string, key: string, contentType: string | undefined): Promise<string> {
    this.presignedUploads.push({ bucket, key, contentType });
    return Promise.resolve(`https://${bucket}.s3.test/${key}?signature=put`);
  }

  presignDownload(bucket: string, key: string, fileName: string): Promise<string> {
    return Promise.resolve(
      `https://${bucket}.s3.test/${key}?signature=get&name=${encodeURIComponent(fileName)}`,
    );
  }

  head(_bucket: string, key: string): Promise<ObjectMetadata | null> {
    return Promise.resolve(this.objects.get(key) ?? null);
  }

  remove(_bucket: string, key: string): Promise<void> {
    this.removed.push(key);
    this.objects.delete(key);
    return Promise.resolve();
  }

  /** Simulates the browser's PUT completing. */
  put(key: string, metadata: Partial<ObjectMetadata> = {}): void {
    this.objects.set(key, {
      sizeBytes: metadata.sizeBytes ?? 1234,
      contentType: metadata.contentType ?? 'image/jpeg',
      checksum: metadata.checksum ?? 'abc123',
    });
  }
}

export interface FileTestTenant {
  runtime: TenantRuntime;
  /** The tenant's default workspace, resolved from the real database. */
  scope: WorkspaceScope;
  connections: TenantConnectionManager;
  client: pg.Client;
  teardown(): Promise<void>;
}

async function maintenanceClient(): Promise<pg.Client> {
  const client = new pg.Client({
    host: HOST,
    port: PORT,
    user: USER,
    password: PASSWORD,
    database: MAINTENANCE_DB,
  });
  try {
    await client.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach PostgreSQL at ${HOST}:${String(PORT)}. Start it with \`pnpm dev:up\`.`,
      { cause: error },
    );
  }
  return client;
}

export async function createFileTestTenant(): Promise<FileTestTenant> {
  const suffix = randomBytes(6).toString('hex');
  const databaseName = `files_${suffix}`;

  const admin = await maintenanceClient();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.end();
  }

  await runTenantMigrations({
    connection: { host: HOST, port: PORT, user: USER, password: PASSWORD, database: databaseName },
    logger: createLogger({}, 'error', () => undefined),
  });

  const client = new pg.Client({
    host: HOST,
    port: PORT,
    user: USER,
    password: PASSWORD,
    database: databaseName,
  });
  await client.connect();

  const connections = new TenantConnectionManager({
    credentialsProvider: new SecretsManagerCredentialsProvider(),
    maxConnectionsPerPool: 4,
  });

  const runtime: TenantRuntime = {
    tenantId: `tnt_${suffix}`,
    organisationId: `org${suffix.padEnd(23, '0').slice(0, 23)}`,
    clusterIdentifier: `cluster-${suffix}`,
    writerEndpoint: `${HOST}:${String(PORT)}`,
    databaseName,
    secretArn: `local://${USER}:${PASSWORD}`,
    bucketName: `bms-test-tnt-${suffix}`,
    schemaVersion: 3,
    capacityPolicy: 'standard',
    awsRegion: 'af-south-1',
    status: 'active',
  };

  const scope = await resolveSystemScope(boundQueryable(connections, runtime), runtime);

  return {
    runtime,
    scope,
    connections,
    client,
    async teardown() {
      await connections.drain();
      await client.end();
      const cleanup = await maintenanceClient();
      try {
        await cleanup.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [databaseName],
        );
        await cleanup.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await cleanup.end();
      }
    },
  };
}
