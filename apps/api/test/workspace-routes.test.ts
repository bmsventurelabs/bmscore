/**
 * Workspace routes, against real PostgreSQL.
 *
 * The other route suite in this directory stubs its domain services, on the grounds that
 * what routes own is auth, roles, validation and projection. That reasoning does not
 * carry here: `resolveWorkspace` *is* SQL — a LEFT JOIN deciding access, a partial index,
 * an advisory lock around a plan limit — so a stub would prove the handler called
 * something, not that the something answers correctly.
 *
 * Two real tenant databases, because the most important assertion in this file is about
 * the *ordering* of the two gates: a cross-tenant request must still fail as 403 at the
 * organisation check, never as the 404 an unreachable workspace produces. Proving that
 * needs two tenants that genuinely exist.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import {
  SecretsManagerCredentialsProvider,
  TenantConnectionManager,
  runTenantMigrations,
} from '@bmscore/tenant-db';
import {
  InMemoryTenantRuntimeResolver,
  makeTestRuntime,
  type TenantRuntime,
} from '@bmscore/tenant-runtime';
import type { AuthenticatedUser, TokenVerifier } from '@bmscore/auth';
import type { ControlPlane } from '@bmscore/control-plane';
import { UnauthorizedError, createLogger } from '@bmscore/shared';
import { buildApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';

const HOST = process.env.TEST_PG_HOST ?? 'localhost';
const PORT = Number(process.env.TEST_PG_PORT ?? '5432');
const USER = process.env.TEST_PG_USER ?? 'bmscore';
const PASSWORD = process.env.TEST_PG_PASSWORD ?? 'bmscore_local';
const MAINTENANCE_DB = process.env.TEST_PG_DATABASE ?? 'bmscore_dev';

const quiet = createLogger({}, 'error', () => undefined);

/** Organisation owner: implicitly admin in every workspace of the organisation. */
const OWNER = 'user-owner';
/** Ordinary organisation member: needs an explicit workspace membership row. */
const MEMBER = 'user-member';
/** In no organisation at all. */
const OUTSIDER = 'user-outsider';

const ORG = 'a'.repeat(26);
/** A second, genuinely existing tenant — on the `free` plan, which allows one workspace. */
const FREE_ORG = 'b'.repeat(26);

const tokenVerifier: TokenVerifier = {
  async verify(token: string): Promise<AuthenticatedUser> {
    const userId = token.startsWith('token-') ? token.slice('token-'.length) : undefined;
    if (!userId) throw new UnauthorizedError('Invalid token');
    return { userId, email: `${userId}@example.test` };
  },
};

let app: FastifyInstance;
let connections: TenantConnectionManager;
let client: pg.Client;
const databases: string[] = [];

function connection(database: string): pg.ClientConfig {
  return { host: HOST, port: PORT, user: USER, password: PASSWORD, database };
}

async function admin(): Promise<pg.Client> {
  const c = new pg.Client(connection(MAINTENANCE_DB));
  try {
    await c.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach PostgreSQL at ${HOST}:${String(PORT)}. Start it with: pnpm dev:up`,
      { cause: error },
    );
  }
  return c;
}

async function migratedDatabase(label: string): Promise<string> {
  const name = `apiws_${label}_${randomBytes(4).toString('hex')}`.toLowerCase();
  const maintenance = await admin();
  try {
    await maintenance.query(`CREATE DATABASE "${name}"`);
  } finally {
    await maintenance.end();
  }
  databases.push(name);
  await runTenantMigrations({ connection: connection(name), logger: quiet });
  return name;
}

function runtimeFor(organisationId: string, databaseName: string, planKey: 'pro' | 'free') {
  return makeTestRuntime({
    tenantId: organisationId,
    organisationId,
    databaseName,
    writerEndpoint: `${HOST}:${String(PORT)}`,
    secretArn: `local://${USER}:${PASSWORD}`,
    planKey,
  });
}

async function call(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  userId?: string,
  payload?: unknown,
) {
  return app.inject({
    method,
    url,
    headers: userId ? { authorization: `Bearer token-${userId}` } : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}

beforeAll(async () => {
  const mainDb = await migratedDatabase('main');
  const freeDb = await migratedDatabase('free');

  client = new pg.Client(connection(mainDb));
  await client.connect();

  connections = new TenantConnectionManager({
    credentialsProvider: new SecretsManagerCredentialsProvider(),
    maxConnectionsPerPool: 4,
  });

  const main: TenantRuntime = runtimeFor(ORG, mainDb, 'pro');
  const free: TenantRuntime = runtimeFor(FREE_ORG, freeDb, 'free');

  const context = {
    logger: quiet,
    controlPlane: {} as ControlPlane,
    tokenVerifier,
    tenantResolver: new InMemoryTenantRuntimeResolver([
      { runtime: main, members: { [OWNER]: 'owner', [MEMBER]: 'member' } },
      { runtime: free, members: { [OWNER]: 'owner' } },
    ]),
    connections,
    stage: 'test',
    region: 'af-south-1',
    shutdown: async () => connections.drain(),
  } as unknown as AppContext;

  app = await buildApp(context);
  await app.ready();
}, 90_000);

afterAll(async () => {
  await app?.close();
  await connections?.drain();
  await client?.end();

  const maintenance = await admin();
  try {
    for (const name of databases) {
      await maintenance.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [name],
      );
      await maintenance.query(`DROP DATABASE IF EXISTS "${name}"`);
    }
  } finally {
    await maintenance.end();
  }
}, 90_000);

beforeEach(async () => {
  await client.query(`DELETE FROM core.resource_shares`);
  await client.query(`DELETE FROM core.workspace_members`);
  await client.query(`DELETE FROM core.collections`);
  await client.query(`DELETE FROM core.workspaces WHERE NOT is_default`);
});

describe('listing workspaces', () => {
  it('shows an organisation admin every workspace', async () => {
    await call('POST', `/api/organisations/${ORG}/workspaces`, OWNER, { name: 'Operations' });

    const response = await call('GET', `/api/organisations/${ORG}/workspaces`, OWNER);

    expect(response.statusCode).toBe(200);
    expect(response.json().workspaces.map((w: { key: string }) => w.key)).toEqual([
      'general',
      'operations',
    ]);
  });

  it('shows an ordinary member only what they were added to', async () => {
    await call('POST', `/api/organisations/${ORG}/workspaces`, OWNER, { name: 'Operations' });

    const before = await call('GET', `/api/organisations/${ORG}/workspaces`, MEMBER);
    expect(before.json().workspaces).toEqual([]);

    await call('PUT', `/api/organisations/${ORG}/workspaces/operations/members/${MEMBER}`, OWNER, {
      role: 'member',
    });

    const after = await call('GET', `/api/organisations/${ORG}/workspaces`, MEMBER);
    expect(after.json().workspaces.map((w: { key: string }) => w.key)).toEqual(['operations']);
  });

  it('refuses without a token', async () => {
    expect((await call('GET', `/api/organisations/${ORG}/workspaces`)).statusCode).toBe(401);
  });
});

describe('creating a workspace', () => {
  it('derives the key from the name and returns 201', async () => {
    const response = await call('POST', `/api/organisations/${ORG}/workspaces`, OWNER, {
      name: 'Field Service',
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().workspace).toMatchObject({ key: 'field_service', is_default: false });
  });

  it('is an organisation action, so an ordinary member may not', async () => {
    const response = await call('POST', `/api/organisations/${ORG}/workspaces`, MEMBER, {
      name: 'Sales',
    });
    expect(response.statusCode).toBe(403);
  });

  it('refuses past the plan limit with the numbers the UI needs', async () => {
    // `free` allows one workspace, and the migration already seeded `general`.
    const response = await call('POST', `/api/organisations/${FREE_ORG}/workspaces`, OWNER, {
      name: 'Second',
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('plan_limit_exceeded');
  });

  it('validates the body', async () => {
    const response = await call('POST', `/api/organisations/${ORG}/workspaces`, OWNER, {
      name: '',
    });
    expect(response.statusCode).toBe(400);
  });
});

describe('the two gates, and their order', () => {
  it('lets an organisation owner into a workspace they hold no membership row for', async () => {
    // The escape hatch. Without it, the workspace just created would be unreachable by
    // the person who created it.
    const response = await call('GET', `/api/organisations/${ORG}/workspaces/general`, OWNER);

    expect(response.statusCode).toBe(200);
    expect(response.json().role).toBe('owner');
  });

  it('refuses an organisation member who is not a workspace member — as a 404', async () => {
    const response = await call('GET', `/api/organisations/${ORG}/workspaces/general`, MEMBER);
    expect(response.statusCode).toBe(404);
  });

  it('answers an unknown workspace exactly as an unreachable one', async () => {
    // Non-enumeration: a member of one workspace must not be able to map the others by
    // asking for them one at a time.
    const unreachable = await call('GET', `/api/organisations/${ORG}/workspaces/general`, MEMBER);
    const missing = await call('GET', `/api/organisations/${ORG}/workspaces/nope`, MEMBER);

    expect(unreachable.statusCode).toBe(missing.statusCode);
    expect(unreachable.json().error.code).toBe(missing.json().error.code);
  });

  it('still refuses a cross-tenant request as 403, not 404', async () => {
    // THE ordering assertion. `resolveTenant` runs before `resolveWorkspace`, so someone
    // outside the organisation is refused by the organisation gate — which is what
    // `scripts/verify-tenant-isolation.ts` asserts. If the two were ever reversed this
    // would become a 404 and the launch-blocking gate would silently weaken, while every
    // test that only checked "it was refused" carried on passing.
    const response = await call('GET', `/api/organisations/${FREE_ORG}/workspaces/general`, MEMBER);

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('tenant_access_denied');
  });

  it('refuses an outsider at the organisation gate too', async () => {
    const response = await call('GET', `/api/organisations/${ORG}/workspaces/general`, OUTSIDER);
    expect(response.statusCode).toBe(403);
  });

  it('grants entry once a membership row exists, at the granted role', async () => {
    await call('PUT', `/api/organisations/${ORG}/workspaces/general/members/${MEMBER}`, OWNER, {
      role: 'member',
    });

    const response = await call('GET', `/api/organisations/${ORG}/workspaces/general`, MEMBER);
    expect(response.statusCode).toBe(200);
    expect(response.json().role).toBe('member');
  });
});

describe('renaming a workspace', () => {
  it('changes the name and leaves the key alone', async () => {
    const created = await call('POST', `/api/organisations/${ORG}/workspaces`, OWNER, {
      name: 'Feild Service',
    });
    expect(created.json().workspace.key).toBe('feild_service');

    const renamed = await call(
      'PATCH',
      `/api/organisations/${ORG}/workspaces/feild_service`,
      OWNER,
      { name: 'Field Service' },
    );

    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().workspace).toMatchObject({
      name: 'Field Service',
      // The typo is preserved in the key, deliberately: it addresses the workspace in
      // every URL, agent grant and share, so re-deriving it would change what a stored
      // path resolves to.
      key: 'feild_service',
    });

    // And the old URL still works, which is the point of not touching the key.
    const stillThere = await call(
      'GET',
      `/api/organisations/${ORG}/workspaces/feild_service`,
      OWNER,
    );
    expect(stillThere.json().workspace.name).toBe('Field Service');
  });

  it('requires workspace admin', async () => {
    await call('PUT', `/api/organisations/${ORG}/workspaces/general/members/${MEMBER}`, OWNER, {
      role: 'member',
    });

    const response = await call('PATCH', `/api/organisations/${ORG}/workspaces/general`, MEMBER, {
      name: 'Nope',
    });
    expect(response.statusCode).toBe(403);
  });

  it('refuses an empty body', async () => {
    const response = await call('PATCH', `/api/organisations/${ORG}/workspaces/general`, OWNER, {});
    expect(response.statusCode).toBe(400);
  });
});

describe('membership administration', () => {
  it('requires workspace admin, which an ordinary member is not', async () => {
    await call('PUT', `/api/organisations/${ORG}/workspaces/general/members/${MEMBER}`, OWNER, {
      role: 'member',
    });

    const response = await call('GET', `/api/organisations/${ORG}/workspaces/general/members`, MEMBER);
    expect(response.statusCode).toBe(403);
  });

  it('lets a workspace admin manage members, and removal takes effect', async () => {
    await call('PUT', `/api/organisations/${ORG}/workspaces/general/members/${MEMBER}`, OWNER, {
      role: 'admin',
    });

    const listed = await call('GET', `/api/organisations/${ORG}/workspaces/general/members`, MEMBER);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().members).toHaveLength(1);

    const removed = await call(
      'DELETE',
      `/api/organisations/${ORG}/workspaces/general/members/${MEMBER}`,
      OWNER,
    );
    expect(removed.statusCode).toBe(204);

    const after = await call('GET', `/api/organisations/${ORG}/workspaces/general`, MEMBER);
    expect(after.statusCode).toBe(404);
  });
});

describe('shares', () => {
  /** A collection in a second workspace, to share back into `general`. */
  async function seedOpsCollection(): Promise<number> {
    const created = await call('POST', `/api/organisations/${ORG}/workspaces`, OWNER, {
      name: 'Operations',
    });
    const workspaceId = created.json().workspace.id as number;

    const row = await client.query<{ id: string }>(
      `INSERT INTO core.collections (workspace_id, key, name, physical_table)
       VALUES ($1, 'work_orders', 'Work Orders', $2) RETURNING id::text AS id`,
      [workspaceId, `collection_ops_${String(workspaceId)}`],
    );
    return Number(row.rows[0]?.id);
  }

  it('grants, appears on the grantee scope, and revokes', async () => {
    const collectionId = await seedOpsCollection();

    const granted = await call('POST', `/api/organisations/${ORG}/shares`, OWNER, {
      collection_id: collectionId,
      grantee_workspace_key: 'general',
      can_read: true,
    });
    expect(granted.statusCode).toBe(201);
    expect(granted.json().share).toMatchObject({
      collectionKey: 'work_orders',
      ownerWorkspaceKey: 'operations',
      granteeWorkspaceKey: 'general',
      canRead: true,
      canUpdate: false,
    });

    // The share is visible on the scope the grantee resolves — which is what every
    // downstream reachability check will read.
    const scope = await call('GET', `/api/organisations/${ORG}/workspaces/general`, OWNER);
    expect(scope.json().shared_collection_ids).toEqual([collectionId]);

    const revoked = await call(
      'DELETE',
      `/api/organisations/${ORG}/shares/${String(collectionId)}/general`,
      OWNER,
    );
    expect(revoked.statusCode).toBe(204);

    const after = await call('GET', `/api/organisations/${ORG}/workspaces/general`, OWNER);
    expect(after.json().shared_collection_ids).toEqual([]);
  });

  it('is an organisation action — a workspace admin may not grant one', async () => {
    const collectionId = await seedOpsCollection();
    await call('PUT', `/api/organisations/${ORG}/workspaces/general/members/${MEMBER}`, OWNER, {
      role: 'admin',
    });

    // Authority over both sides is required, and a workspace admin has it over one.
    const response = await call('POST', `/api/organisations/${ORG}/shares`, MEMBER, {
      collection_id: collectionId,
      grantee_workspace_key: 'general',
      can_read: true,
    });
    expect(response.statusCode).toBe(403);
  });

  it('refuses a share that grants writes without read', async () => {
    const collectionId = await seedOpsCollection();

    const response = await call('POST', `/api/organisations/${ORG}/shares`, OWNER, {
      collection_id: collectionId,
      grantee_workspace_key: 'general',
      can_read: false,
      can_update: true,
    });
    expect(response.statusCode).toBe(400);
  });

  it('404s an unknown grantee workspace', async () => {
    const collectionId = await seedOpsCollection();

    const response = await call('POST', `/api/organisations/${ORG}/shares`, OWNER, {
      collection_id: collectionId,
      grantee_workspace_key: 'no-such-workspace',
      can_read: true,
    });
    expect(response.statusCode).toBe(404);
  });
});
