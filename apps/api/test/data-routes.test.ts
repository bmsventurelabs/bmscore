/**
 * Phase 2 route tests (plan.md §13-§19).
 *
 * The domain services are stubbed here on purpose. Whether the generated DDL is valid
 * and whether keyset pagination is correct are settled in `@bmscore/records` against a
 * real PostgreSQL. What is only testable at this layer is everything the routes
 * themselves own: authentication, the membership checks, the owner/admin split on
 * schema changes, request validation, and the response projection.
 *
 * The *connection manager* is real, and points at a real migrated tenant database. That
 * is new, and it is not a weakening of the rule above: resolving a workspace is itself a
 * database read — a LEFT JOIN against `core.workspace_members` — so the second
 * authorisation gate cannot be exercised by a pool that refuses to connect. The stub
 * that used to throw "routes must not reach the database directly" was asserting a
 * premise that stopped being true when workspaces arrived.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { InMemoryTenantRuntimeResolver, type TenantRuntime } from '@bmscore/tenant-runtime';
import {
  SecretsManagerCredentialsProvider,
  TenantConnectionManager,
  runTenantMigrations,
} from '@bmscore/tenant-db';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import type { AuthenticatedUser, TokenVerifier } from '@bmscore/auth';
import type { ControlPlane, Membership } from '@bmscore/control-plane';
import { UnauthorizedError } from '@bmscore/shared';
import type {
  CollectionMetadata,
  MetadataCache,
  RecordEngine,
  RecordView,
  SchemaManager,
} from '@bmscore/records';
import type { FileService } from '@bmscore/files';
import { buildApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';

const PG_HOST = process.env.TEST_PG_HOST ?? 'localhost';
const PG_PORT = Number(process.env.TEST_PG_PORT ?? '5432');
const PG_USER = process.env.TEST_PG_USER ?? 'bmscore';
const PG_PASSWORD = process.env.TEST_PG_PASSWORD ?? 'bmscore_local';
const PG_MAINTENANCE = process.env.TEST_PG_DATABASE ?? 'bmscore_dev';

function pgConfig(database: string): pg.ClientConfig {
  return { host: PG_HOST, port: PG_PORT, user: PG_USER, password: PG_PASSWORD, database };
}

async function createMigratedDatabase(): Promise<string> {
  const name = `apidr_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client(pgConfig(PG_MAINTENANCE));
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  await runTenantMigrations({
    connection: pgConfig(name),
    logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
  });
  return name;
}

async function dropDatabase(name: string): Promise<void> {
  const admin = new pg.Client(pgConfig(PG_MAINTENANCE));
  await admin.connect();
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [name],
    );
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  } finally {
    await admin.end();
  }
}

const OWNER = 'user-owner';
const MEMBER = 'user-member';
const OUTSIDER = 'user-outsider';
const ORG = 'aaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_ORG = 'bbbbbbbbbbbbbbbbbbbbbbbbbb';

const RUNTIME: TenantRuntime = {
  tenantId: ORG,
  organisationId: ORG,
  clusterIdentifier: `bms-test-tnt-${ORG}`,
  writerEndpoint: `${PG_HOST}:${String(PG_PORT)}`,
  databaseName: 'PLACEHOLDER',
  secretArn: `local://${PG_USER}:${PG_PASSWORD}`,
  bucketName: `bms-test-tnt-${ORG}`,
  schemaVersion: 3,
  capacityPolicy: 'standard',
  awsRegion: 'af-south-1',
  status: 'active',
};

const OTHER_RUNTIME: TenantRuntime = { ...RUNTIME, tenantId: OTHER_ORG, organisationId: OTHER_ORG };

const tokenVerifier: TokenVerifier = {
  async verify(token: string): Promise<AuthenticatedUser> {
    const userId = token.startsWith('token-') ? token.slice('token-'.length) : undefined;
    if (!userId) throw new UnauthorizedError('Invalid token');
    return { userId, email: `${userId}@example.test` };
  },
};

/** Only OWNER and MEMBER belong to ORG; OUTSIDER belongs to nothing. */
function membership(userId: string): Membership {
  return {
    user_id: userId,
    organisation_id: ORG,
    role: 'owner',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

const controlPlane = {
  memberships: {
    getMembership: async (userId: string, orgId: string) =>
      orgId === ORG && [OWNER, MEMBER, WRONG_WORKSPACE].includes(userId)
        ? membership(userId)
        : undefined,
  },
} as unknown as ControlPlane;

// --- Stub domain services --------------------------------------------------

const technicians: CollectionMetadata = {
  id: 2,
  key: 'technicians',
  name: 'Technicians',
  description: null,
  physicalTable: 'collection_2',
  isSystem: false,
  fields: [],
};

const vehicles: CollectionMetadata = {
  id: 1,
  key: 'vehicles',
  name: 'Vehicles',
  description: 'Fleet',
  physicalTable: 'collection_1',
  isSystem: false,
  fields: [
    {
      id: 101,
      collectionId: 1,
      key: 'registration',
      name: 'Registration',
      fieldType: 'text',
      physicalColumn: 'field_101',
      isRequired: true,
      isUnique: false,
      options: {},
      relatedCollectionId: null,
      position: 0,
    },
    {
      id: 102,
      collectionId: 1,
      key: 'assigned',
      name: 'Assigned',
      fieldType: 'relationship',
      physicalColumn: 'rel_102',
      isRequired: false,
      isUnique: false,
      options: {},
      relatedCollectionId: 2,
      position: 1,
    },
    {
      id: 103,
      collectionId: 1,
      key: 'driver',
      name: 'Driver',
      fieldType: 'user',
      physicalColumn: 'field_103',
      isRequired: false,
      isUnique: false,
      options: {},
      relatedCollectionId: null,
      position: 2,
    },
  ],
};

const record: RecordView = {
  id: '7',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  created_by: OWNER,
  updated_by: OWNER,
  fields: { registration: 'CA 123-456', assigned: [], driver: null },
};

const schemaManager = {
  listCollections: vi.fn(async () => [vehicles, technicians]),
  getCollection: vi.fn(async () => vehicles),
  createCollection: vi.fn(async () => vehicles),
  renameCollection: vi.fn(async () => vehicles),
  deleteCollection: vi.fn(async () => undefined),
  addField: vi.fn(async () => vehicles.fields[0]!),
  renameField: vi.fn(async () => vehicles.fields[0]!),
  deleteField: vi.fn(async () => undefined),
} as unknown as SchemaManager;

const recordEngine = {
  listRecords: vi.fn(async () => ({ records: [record], next_cursor: null, has_more: false })),
  getRecord: vi.fn(async () => record),
  createRecord: vi.fn(async () => record),
  updateRecord: vi.fn(async () => record),
  deleteRecord: vi.fn(async () => undefined),
} as unknown as RecordEngine;

const files = {
  requestUpload: vi.fn(async () => ({
    file_id: '9',
    upload_url: 'https://bucket.s3.test/key?sig',
    s3_key: 'collections/1/fields/104/uuid/a.jpg',
  })),
  completeUpload: vi.fn(async () => ({
    id: '9',
    file_name: 'a.jpg',
    content_type: 'image/jpeg',
    size_bytes: 10,
    status: 'uploaded',
    record_id: '7',
  })),
  getDownloadUrl: vi.fn(async () => 'https://bucket.s3.test/key?get'),
  deleteFile: vi.fn(async () => undefined),
} as unknown as FileService;

/** An organisation member who is not a member of the workspace under test. */
const WRONG_WORKSPACE = 'user-wrong-workspace';

let app: FastifyInstance;
let connections: TenantConnectionManager;
let databaseName: string;

beforeAll(async () => {
  databaseName = await createMigratedDatabase();

  connections = new TenantConnectionManager({
    credentialsProvider: new SecretsManagerCredentialsProvider(),
    maxConnectionsPerPool: 4,
  });

  // MEMBER and OWNER may enter `general`; WRONG_WORKSPACE is in the organisation but
  // holds no workspace membership, which is the axis this suite gained.
  const seed = new pg.Client(pgConfig(databaseName));
  await seed.connect();
  await seed.query(
    `INSERT INTO core.workspace_members (workspace_id, user_id, role) VALUES (1, $1, 'member')`,
    [MEMBER],
  );
  await seed.end();

  RUNTIME.databaseName = databaseName;
  OTHER_RUNTIME.databaseName = databaseName;

  const context: AppContext = {
    logger: { debug() {}, info() {}, warn() {}, error() {}, child: () => context.logger },
    controlPlane,
    tokenVerifier,
    tenantResolver: new InMemoryTenantRuntimeResolver([
      {
        runtime: RUNTIME,
        members: {
          [OWNER]: 'owner',
          [MEMBER]: 'member',
          // In the organisation, deliberately not in the workspace.
          [WRONG_WORKSPACE]: 'member',
        },
      },
      { runtime: OTHER_RUNTIME, members: {} },
    ]),
    connections,
    metadata: {} as MetadataCache,
    schemaManager,
    recordEngine,
    files,
    stage: 'test',
    region: 'af-south-1',
    shutdown: async () => connections.drain(),
  };

  app = await buildApp(context);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await connections.drain();
  await dropDatabase(databaseName);
});

const auth = (userId: string) => ({ authorization: `Bearer token-${userId}` });
const base = `/api/organisations/${ORG}/workspaces/general`;

describe('authorisation', () => {
  it('rejects unauthenticated callers on every data route', async () => {
    const routes: [string, string][] = [
      ['GET', `${base}/collections`],
      ['POST', `${base}/collections`],
      ['POST', `${base}/collections/vehicles/records/query`],
      ['GET', `${base}/collections/vehicles/records/7`],
      ['GET', `${base}/files/9/download-url`],
    ];

    for (const [method, url] of routes) {
      const response = await app.inject({ method: method as 'GET', url });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  /** plan.md line 2091: a browser-supplied organisation id is never proof of access. */
  it('refuses a caller with no membership, without revealing whether the org exists', async () => {
    const known = await app.inject({
      method: 'GET',
      url: `/api/organisations/${OTHER_ORG}/workspaces/general/collections`,
      headers: auth(OUTSIDER),
    });
    const unknown = await app.inject({
      method: 'GET',
      url: `/api/organisations/cccccccccccccccccccccccccc/workspaces/general/collections`,
      headers: auth(OUTSIDER),
    });

    expect(known.statusCode).toBe(403);
    expect(unknown.statusCode).toBe(403);
    expect(known.json()).toEqual(unknown.json());
  });

  /** plan.md line 725: only authorised humans may alter tenant schemas. */
  it('lets only owners and admins change the schema', async () => {
    const asMember = await app.inject({
      method: 'POST',
      url: `${base}/collections`,
      headers: auth(MEMBER),
      payload: { name: 'Nope' },
    });
    expect(asMember.statusCode).toBe(403);

    const asOwner = await app.inject({
      method: 'POST',
      url: `${base}/collections`,
      headers: auth(OWNER),
      payload: { name: 'Vehicles' },
    });
    expect(asOwner.statusCode).toBe(201);
  });

  /**
   * The axis workspaces added: in the organisation, but not in this workspace.
   *
   * Refused as 404 rather than 403, so a member of one workspace cannot map the others
   * by asking for them one at a time — while a caller from *outside the organisation*
   * still gets the 403 above, because the organisation gate runs first.
   */
  it('refuses an organisation member who is not a member of the workspace', async () => {
    const read = await app.inject({
      method: 'POST',
      url: `${base}/collections/vehicles/records/query`,
      headers: auth(WRONG_WORKSPACE),
      payload: {},
    });
    expect(read.statusCode).toBe(404);

    const write = await app.inject({
      method: 'POST',
      url: `${base}/collections/vehicles/records`,
      headers: auth(WRONG_WORKSPACE),
      payload: { registration: 'CA 1' },
    });
    expect(write.statusCode).toBe(404);
  });

  it('refuses a workspace that does not exist, the same way', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/organisations/${ORG}/workspaces/no-such-workspace/collections`,
      headers: auth(OWNER),
    });
    expect(response.statusCode).toBe(404);
  });

  it('lets an ordinary member read and write records', async () => {
    const read = await app.inject({
      method: 'POST',
      url: `${base}/collections/vehicles/records/query`,
      headers: auth(MEMBER),
      payload: {},
    });
    expect(read.statusCode).toBe(200);

    const write = await app.inject({
      method: 'POST',
      url: `${base}/collections/vehicles/records`,
      headers: auth(MEMBER),
      payload: { registration: 'CA 1' },
    });
    expect(write.statusCode).toBe(201);
  });
});

describe('collection projection', () => {
  it('exposes keys and never the generated physical names', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `${base}/collections`,
      headers: auth(OWNER),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { collections: { key: string; fields: unknown[] }[] };

    const serialised = JSON.stringify(body);
    expect(serialised).not.toContain('collection_1');
    expect(serialised).not.toContain('field_101');
    expect(serialised).not.toContain('physical');

    expect(body.collections.map((collection) => collection.key)).toEqual([
      'vehicles',
      'technicians',
    ]);
  });

  it('reports a relationship target by key rather than internal id', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `${base}/collections/vehicles`,
      headers: auth(OWNER),
    });

    const body = response.json() as {
      collection: { fields: { key: string; related_collection: string | null }[] };
    };
    const assigned = body.collection.fields.find((field) => field.key === 'assigned');
    expect(assigned?.related_collection).toBe('technicians');
  });
});

describe('validation', () => {
  it('rejects a collection with no name', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/collections`,
      headers: auth(OWNER),
      payload: { name: '   ' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'validation_error' } });
  });

  it('rejects an unknown field type', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/collections/vehicles/fields`,
      headers: auth(OWNER),
      payload: { name: 'Weird', type: 'formula' },
    });
    expect(response.statusCode).toBe(400);
  });

  it('caps the page size instead of trusting the caller', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/collections/vehicles/records/query`,
      headers: auth(OWNER),
      payload: { limit: 10_000 },
    });
    expect(response.statusCode).toBe(400);
  });

  /**
   * A `user` field stores a user id, and nothing in the tenant database knows what a
   * membership is — so the route has to be the one to refuse a stranger.
   */
  it('refuses a user field value that is not a member of the organisation', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/collections/vehicles/records`,
      headers: auth(OWNER),
      payload: { registration: 'CA 2', driver: OUTSIDER },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain('Not a member');
  });

  it('accepts a user field value that is a member', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/collections/vehicles/records`,
      headers: auth(OWNER),
      payload: { registration: 'CA 3', driver: MEMBER },
    });
    expect(response.statusCode).toBe(201);
  });
});

describe('files', () => {
  it('returns an upload ticket', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/collections/vehicles/fields/photos/uploads`,
      headers: auth(OWNER),
      payload: { file_name: 'a.jpg', content_type: 'image/jpeg' },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ file_id: '9', upload_url: expect.any(String) });
  });

  it('requires a record id to complete an upload', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/files/9/complete`,
      headers: auth(OWNER),
      payload: {},
    });
    expect(response.statusCode).toBe(400);
  });
});

describe('deletes', () => {
  it('returns 204 with no body', async () => {
    const response = await app.inject({
      method: 'DELETE',
      url: `${base}/collections/vehicles/records/7`,
      headers: auth(OWNER),
    });

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
  });
});
