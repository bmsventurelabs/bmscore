/**
 * Phase 1 acceptance tests (plan.md lines 2233-2261).
 *
 * These run the real Fastify app with injected in-memory control-plane and tenant
 * fixtures. The pieces under test — the auth plugin, the tenant resolver, the route
 * handlers, the error translation — are the production implementations; only the
 * DynamoDB and Postgres edges are replaced.
 *
 * The isolation assertions at the bottom are the launch-blocking ones from plan.md
 * §54, expressed as executable checks: Organisation A cannot be reached by a member
 * of Organisation B, through any route.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { InMemoryTenantRuntimeResolver, type TenantRuntime } from '@bmscore/tenant-runtime';
import { TenantConnectionManager, type CredentialsProvider } from '@bmscore/tenant-db';
import type { AuthenticatedUser, TokenVerifier } from '@bmscore/auth';
import type { ControlPlane, Membership, Organisation } from '@bmscore/control-plane';
import { UnauthorizedError } from '@bmscore/shared';
import { MetadataCache, RecordEngine, SchemaManager } from '@bmscore/records';
import { FileService } from '@bmscore/files';
import { buildApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';

const USER_A = 'user-a';
const USER_B = 'user-b';
const ORG_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaa';
const ORG_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbb';

function runtime(organisationId: string, name: string): TenantRuntime {
  return {
    tenantId: organisationId,
    organisationId,
    clusterIdentifier: `bms-test-tnt-${organisationId}`,
    writerEndpoint: `${name}.cluster.test`,
    databaseName: `tenant_${organisationId}`,
    secretArn: `local://app_${name}:pw_${name}`,
    bucketName: `bms-test-tnt-${organisationId}`,
    schemaVersion: 1,
    capacityPolicy: 'standard',
    awsRegion: 'af-south-1',
    status: 'active',
  };
}

const RUNTIME_A = runtime(ORG_A, 'orga');
const RUNTIME_B = runtime(ORG_B, 'orgb');

/** Accepts `token-<userId>`; anything else is rejected, as a real verifier would. */
const tokenVerifier: TokenVerifier = {
  async verify(token: string): Promise<AuthenticatedUser> {
    const userId = token.startsWith('token-') ? token.slice('token-'.length) : undefined;
    if (!userId || ![USER_A, USER_B].includes(userId)) {
      throw new UnauthorizedError('Invalid or expired token');
    }
    return { userId, email: `${userId}@example.test` };
  },
};

function organisation(id: string, name: string, owner: string): Organisation {
  return {
    organisation_id: id,
    name,
    created_by: owner,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

function membership(userId: string, organisationId: string): Membership {
  return {
    user_id: userId,
    organisation_id: organisationId,
    role: 'owner',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

const organisations = [
  organisation(ORG_A, 'Organisation A', USER_A),
  organisation(ORG_B, 'Organisation B', USER_B),
];
const memberships = [membership(USER_A, ORG_A), membership(USER_B, ORG_B)];

const controlPlane = {
  organisations: {
    get: async (id: string) => organisations.find((o) => o.organisation_id === id),
  },
  memberships: {
    getMembership: async (userId: string, orgId: string) =>
      memberships.find((m) => m.user_id === userId && m.organisation_id === orgId),
    listForUser: async (userId: string) => memberships.filter((m) => m.user_id === userId),
  },
  tenantRegistry: {
    get: async (id: string) =>
      id === ORG_A
        ? { organisation_id: ORG_A, status: 'active' }
        : id === ORG_B
          ? { organisation_id: ORG_B, status: 'active' }
          : undefined,
  },
} as unknown as ControlPlane;

const credentials: CredentialsProvider = {
  get: async () => ({ username: 'test', password: 'test' }),
  invalidate: () => {},
};

/**
 * Each fake pool answers with the database it was configured for, so a route that
 * reached the wrong tenant's pool would return the wrong database name and fail the
 * assertion rather than passing silently.
 */
function fakePool(config: pg.PoolConfig): pg.Pool {
  return {
    query: async () => ({
      rows: [
        {
          database_name: config.database,
          current_role: config.user,
          migrations_applied: '1',
        },
      ],
      rowCount: 1,
    }),
    end: async () => {},
    connect: async () => {
      throw new Error('not used');
    },
  } as unknown as pg.Pool;
}

let app: FastifyInstance;
let connections: TenantConnectionManager;

beforeAll(async () => {
  connections = new TenantConnectionManager({
    credentialsProvider: credentials,
    createPool: fakePool,
  });

  // Phase 2's services are constructed but never reached by these Phase 1 tests; they
  // are here so the context is complete rather than partially typed.
  const metadata = new MetadataCache();

  const context: AppContext = {
    logger: { debug() {}, info() {}, warn() {}, error() {}, child: () => context.logger },
    controlPlane,
    tokenVerifier,
    tenantResolver: new InMemoryTenantRuntimeResolver([
      { runtime: RUNTIME_A, members: { [USER_A]: 'owner' } },
      { runtime: RUNTIME_B, members: { [USER_B]: 'owner' } },
    ]),
    connections,
    metadata,
    schemaManager: new SchemaManager({ connections, metadata }),
    recordEngine: new RecordEngine({ connections, metadata }),
    files: new FileService({ connections, metadata }),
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
});

const auth = (userId: string) => ({ authorization: `Bearer token-${userId}` });

describe('health', () => {
  it('reports ok without authentication', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok' });
  });
});

describe('authentication', () => {
  it('rejects a request with no token', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/organisations' });
    expect(response.statusCode).toBe(401);
  });

  it('rejects a malformed Authorization header', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/organisations',
      headers: { authorization: 'token-user-a' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects an invalid token', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/organisations',
      headers: { authorization: 'Bearer forged' },
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('acceptance: logged-in user reaches their dashboard (plan.md line 2250)', () => {
  it('lists only the organisations the caller belongs to', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/organisations',
      headers: auth(USER_A),
    });

    expect(response.statusCode).toBe(200);
    const { organisations: listed } = response.json();
    expect(listed).toHaveLength(1);
    expect(listed[0].organisation_id).toBe(ORG_A);
  });

  it('connects to the correct tenant database (plan.md line 2252)', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/organisations/${ORG_A}/dashboard`,
      headers: auth(USER_A),
    });

    expect(response.statusCode).toBe(200);
    // The database name comes back from the connection itself, not the registry.
    expect(response.json().tenant.database_name).toBe(`tenant_${ORG_A}`);
  });

  it('routes each user to their own database, not a shared one', async () => {
    const [a, b] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/organisations/${ORG_A}/dashboard`,
        headers: auth(USER_A),
      }),
      app.inject({
        method: 'GET',
        url: `/api/organisations/${ORG_B}/dashboard`,
        headers: auth(USER_B),
      }),
    ]);

    expect(a.json().tenant.database_name).toBe(`tenant_${ORG_A}`);
    expect(b.json().tenant.database_name).toBe(`tenant_${ORG_B}`);
    expect(a.json().tenant.database_name).not.toBe(b.json().tenant.database_name);
  });
});

describe('acceptance: Organisation A cannot access Organisation B (plan.md line 2258)', () => {
  it('denies cross-tenant dashboard access', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/organisations/${ORG_A}/dashboard`,
      headers: auth(USER_B),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('tenant_access_denied');
  });

  it('denies cross-tenant organisation reads', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/organisations/${ORG_A}`,
      headers: auth(USER_B),
    });

    expect(response.statusCode).toBe(403);
  });

  it('never leaks tenant infrastructure detail in a response', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/organisations/${ORG_A}`,
      headers: auth(USER_A),
    });

    // plan.md line 2093: credentials and infrastructure identifiers stay server-side.
    const body = response.payload;
    expect(body).not.toContain('secretArn');
    expect(body).not.toContain(RUNTIME_A.writerEndpoint);
    expect(body).not.toContain(RUNTIME_A.clusterIdentifier);
    expect(body).not.toContain(RUNTIME_A.bucketName);
  });

  it('gives the same answer for another tenant and a non-existent one', async () => {
    const [other, missing] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/organisations/${ORG_A}`,
        headers: auth(USER_B),
      }),
      app.inject({
        method: 'GET',
        url: '/api/organisations/zzzzzzzzzzzzzzzzzzzzzzzzzz',
        headers: auth(USER_B),
      }),
    ]);

    expect(other.statusCode).toBe(missing.statusCode);
    expect(other.json().error).toEqual(missing.json().error);
  });
});
