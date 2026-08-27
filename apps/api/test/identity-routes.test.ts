/**
 * Identity routes: the caller's own profile, and the organisation directory.
 *
 * Stubbed dependencies, on the same reasoning as `data-routes.test.ts`: what these
 * routes own is authentication, the membership gate, validation, projection and — the
 * part that is genuinely easy to get wrong — the *order* in which Cognito and the
 * projection are written. Whether DynamoDB honours an UpdateExpression is settled in
 * `users.repository.test.ts`, and no stub here could tell us anything about it.
 *
 * Four properties are worth having a test hold still:
 *
 *   1. `GET /me` self-heals. A user with no projection row must still get a profile,
 *      because the row can be absent for reasons that are nobody's fault — an account
 *      older than the table, or a PostConfirmation trigger that swallowed its error.
 *   2. `PATCH /me` writes Cognito first. Reversed, a name Cognito rejects is already in
 *      every member list before the failure surfaces, and nothing reconciles it.
 *   3. The directory is gated by membership, like every other organisation-scoped route.
 *   4. The directory names everyone it can and still returns the people it cannot.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { InMemoryTenantRuntimeResolver, type TenantRuntime } from '@bmscore/tenant-runtime';
import type {
  AuthenticatedUser,
  CognitoUserProfile,
  TokenVerifier,
  UserProfileClient,
} from '@bmscore/auth';
import type { ControlPlane, Membership, UserProfile } from '@bmscore/control-plane';
import { UnauthorizedError } from '@bmscore/shared';
import { buildApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';

const ORG = 'a'.repeat(26);
const OTHER_ORG = 'b'.repeat(26);

/** Has a projection row, and a display name. */
const OWNER = 'user-owner';
/** In the organisation, but the projection has never seen them. */
const UNPROJECTED = 'user-unprojected';
/** In no organisation at all. */
const OUTSIDER = 'user-outsider';

const NOW = '2026-08-27T00:00:00.000Z';

const RUNTIME: TenantRuntime = {
  tenantId: ORG,
  organisationId: ORG,
  clusterIdentifier: `bms-test-tnt-${ORG}`,
  writerEndpoint: 'localhost:5432',
  databaseName: 'unused',
  secretArn: 'local://unused:unused',
  bucketName: `bms-test-tnt-${ORG}`,
  schemaVersion: 7,
  capacityPolicy: 'standard',
  awsRegion: 'af-south-1',
  status: 'active',
};

const tokenVerifier: TokenVerifier = {
  async verify(token: string): Promise<AuthenticatedUser> {
    const userId = token.startsWith('token-') ? token.slice('token-'.length) : undefined;
    if (!userId) throw new UnauthorizedError('Invalid token');
    return { userId, email: `${userId}@example.test` };
  },
};

function membership(userId: string, role: Membership['role'], email?: string): Membership {
  return {
    user_id: userId,
    organisation_id: ORG,
    role,
    ...(email ? { email } : {}),
    created_at: NOW,
    updated_at: NOW,
  };
}

// --- Stubs -----------------------------------------------------------------

/** Every write is recorded in order, so the Cognito-then-projection sequence is testable. */
let writes: string[];
let profiles: Map<string, UserProfile>;
let cognitoUsers: Map<string, CognitoUserProfile>;
let cognitoRejects: boolean;

const controlPlane = {
  memberships: {
    listForOrganisation: async (organisationId: string) =>
      organisationId === ORG
        ? [
            membership(OWNER, 'owner', 'owner@example.test'),
            // Deliberately carries an email of its own: it is the only thing known
            // about somebody the projection has not reached.
            membership(UNPROJECTED, 'member', 'joined@example.test'),
          ]
        : [],
  },
  users: {
    get: async (userId: string) => profiles.get(userId),
    batchGet: async (userIds: readonly string[]) => {
      const found = new Map<string, UserProfile>();
      for (const userId of userIds) {
        const profile = profiles.get(userId);
        if (profile) found.set(userId, profile);
      }
      return found;
    },
    upsertProfile: async (input: {
      userId: string;
      email: string;
      displayName?: string;
      preferences?: Record<string, unknown>;
      now: string;
    }) => {
      writes.push(`projection:${input.userId}`);
      const existing = profiles.get(input.userId);
      const written: UserProfile = {
        user_id: input.userId,
        email: input.email,
        ...((input.displayName ?? existing?.display_name)
          ? { display_name: input.displayName ?? existing?.display_name }
          : {}),
        preferences: (input.preferences ??
          existing?.preferences ??
          {}) as UserProfile['preferences'],
        created_at: existing?.created_at ?? input.now,
        updated_at: input.now,
      };
      profiles.set(input.userId, written);
      return written;
    },
  },
} as unknown as ControlPlane;

const userProfiles: UserProfileClient = {
  async getProfile(accessToken: string) {
    const userId = accessToken.slice('token-'.length);
    const user = cognitoUsers.get(userId);
    if (!user) throw new UnauthorizedError('Invalid or expired token');
    return user;
  },
  async setDisplayName(accessToken: string, displayName: string) {
    if (cognitoRejects) throw new Error('Cognito refused the attribute');
    const userId = accessToken.slice('token-'.length);
    writes.push(`cognito:${userId}`);
    const user = cognitoUsers.get(userId);
    if (user) cognitoUsers.set(userId, { ...user, displayName });
  },
};

let app: FastifyInstance;

async function call(method: 'GET' | 'PATCH', url: string, userId?: string, payload?: unknown) {
  return app.inject({
    method,
    url,
    headers: userId ? { authorization: `Bearer token-${userId}` } : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}

beforeEach(async () => {
  writes = [];
  cognitoRejects = false;

  profiles = new Map([
    [
      OWNER,
      {
        user_id: OWNER,
        email: 'owner@example.test',
        display_name: 'Ayanda Ntuli',
        preferences: {},
        created_at: NOW,
        updated_at: NOW,
      },
    ],
  ]);

  cognitoUsers = new Map<string, CognitoUserProfile>([
    [OWNER, { userId: OWNER, email: 'owner@example.test', displayName: 'Ayanda Ntuli' }],
    // Cognito has always held this person's name; nothing could read it back until now.
    [
      UNPROJECTED,
      { userId: UNPROJECTED, email: 'Riaan@Example.Test', displayName: 'Riaan de Wet' },
    ],
    [OUTSIDER, { userId: OUTSIDER, email: 'outsider@example.test' }],
  ]);

  const context = {
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    },
    controlPlane,
    tokenVerifier,
    userProfiles,
    tenantResolver: new InMemoryTenantRuntimeResolver([
      { runtime: RUNTIME, members: { [OWNER]: 'owner', [UNPROJECTED]: 'member' } },
      {
        runtime: { ...RUNTIME, tenantId: OTHER_ORG, organisationId: OTHER_ORG },
        members: {},
      },
    ]),
    stage: 'test',
    region: 'af-south-1',
    shutdown: async () => {},
  } as unknown as AppContext;

  app = await buildApp(context);
  await app.ready();
});

describe('GET /api/me', () => {
  it('refuses an unauthenticated caller', async () => {
    expect((await call('GET', '/api/me')).statusCode).toBe(401);
  });

  it('returns the projection when there is one, without touching Cognito', async () => {
    const response = await call('GET', '/api/me', OWNER);

    expect(response.statusCode).toBe(200);
    expect(response.json().user).toMatchObject({
      user_id: OWNER,
      email: 'owner@example.test',
      display_name: 'Ayanda Ntuli',
    });
    expect(writes).toEqual([]);
  });

  it('projects from Cognito when the row is missing, and writes it', async () => {
    expect(profiles.has(UNPROJECTED)).toBe(false);

    const response = await call('GET', '/api/me', UNPROJECTED);

    expect(response.statusCode).toBe(200);
    // The name has been in Cognito the whole time — this is the first read of it.
    expect(response.json().user.display_name).toBe('Riaan de Wet');
    expect(writes).toEqual([`projection:${UNPROJECTED}`]);
    // Written, so nobody else's member list has to wait for this person to sign in again.
    expect(profiles.get(UNPROJECTED)?.display_name).toBe('Riaan de Wet');
  });

  it('needs no organisation — a profile is not organisation-scoped', async () => {
    // OUTSIDER belongs to nothing, and still has a profile. Membership gates what you
    // may reach, never who you are.
    const response = await call('GET', '/api/me', OUTSIDER);

    expect(response.statusCode).toBe(200);
    expect(response.json().user.user_id).toBe(OUTSIDER);
  });
});

describe('PATCH /api/me', () => {
  it('writes Cognito before the projection', async () => {
    const response = await call('PATCH', '/api/me', OWNER, { display_name: 'Ayanda N.' });

    expect(response.statusCode).toBe(200);
    expect(response.json().user.display_name).toBe('Ayanda N.');
    expect(writes).toEqual([`cognito:${OWNER}`, `projection:${OWNER}`]);
  });

  it('leaves the projection untouched when Cognito refuses', async () => {
    cognitoRejects = true;

    const response = await call('PATCH', '/api/me', OWNER, { display_name: 'Rejected' });

    expect(response.statusCode).toBe(500);
    expect(writes).toEqual([]);
    expect(profiles.get(OWNER)?.display_name).toBe('Ayanda Ntuli');
  });

  it('writes preferences without touching Cognito, which does not hold them', async () => {
    const response = await call('PATCH', '/api/me', OWNER, {
      preferences: { theme: 'dark', timezone: 'Africa/Johannesburg' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().user.preferences).toEqual({
      theme: 'dark',
      timezone: 'Africa/Johannesburg',
    });
    expect(writes).toEqual([`projection:${OWNER}`]);
  });

  it('rejects an empty body, an unknown preference and a blank name', async () => {
    expect((await call('PATCH', '/api/me', OWNER, {})).statusCode).toBe(400);
    expect((await call('PATCH', '/api/me', OWNER, { display_name: '   ' })).statusCode).toBe(400);
    expect(
      (await call('PATCH', '/api/me', OWNER, { preferences: { colour: 'blue' } })).statusCode,
    ).toBe(400);
    expect(writes).toEqual([]);
  });
});

describe('GET /api/organisations/:organisationId/users', () => {
  it('refuses somebody who is not in the organisation', async () => {
    expect((await call('GET', `/api/organisations/${ORG}/users`, OUTSIDER)).statusCode).toBe(403);
  });

  it('refuses a member of a different organisation', async () => {
    expect((await call('GET', `/api/organisations/${OTHER_ORG}/users`, OWNER)).statusCode).toBe(
      403,
    );
  });

  it('is readable by an ordinary member, not only an admin', async () => {
    const response = await call('GET', `/api/organisations/${ORG}/users`, UNPROJECTED);
    expect(response.statusCode).toBe(200);
  });

  it('names whoever it can and still returns whoever it cannot', async () => {
    const response = await call('GET', `/api/organisations/${ORG}/users`, OWNER);

    expect(response.statusCode).toBe(200);
    const users = response.json().users as {
      user_id: string;
      display_name: string | null;
      email: string | null;
      role: string;
    }[];

    // Sorted by what the client will actually display, so the order matches the labels.
    expect(users.map((user) => user.user_id)).toEqual([OWNER, UNPROJECTED]);
    expect(users[0]).toMatchObject({ display_name: 'Ayanda Ntuli', role: 'owner' });
    // No projection row: still listed, still has an email, because the membership row
    // carried one. Omitting the person would be worse than naming them by email.
    expect(users[1]).toMatchObject({
      display_name: null,
      email: 'joined@example.test',
      role: 'member',
    });
  });
});
