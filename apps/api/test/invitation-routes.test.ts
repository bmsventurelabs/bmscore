/**
 * Invitations and organisation membership.
 *
 * Stubbed dependencies, on the same reasoning as `identity-routes.test.ts`: what these
 * routes own is the membership gate, the role arithmetic, and the handful of orderings
 * that are only wrong in a way you find out about months later. Whether DynamoDB honours
 * a ConditionExpression is not in question here and no stub could answer it — the
 * in-memory tables below simply behave as the real ones are configured to.
 *
 * What is worth holding still:
 *
 *   1. **The token never appears anywhere but the email.** Not in a response, not in
 *      the stored row. This is the property the whole invitation flow rests on.
 *   2. **Accepting requires being the person invited.** A forwarded link must not be a
 *      way into somebody else's organisation, and the address is checked against
 *      Cognito rather than against the JWT — which on an access-token pool carries no
 *      email at all — or the projection, which may lag.
 *   3. **The membership is written before the invitation is spent.** Reversed, a
 *      failure between the two burns an invitation and leaves nobody a member.
 *   4. **An organisation cannot be left without an owner**, by removal, by demotion, or
 *      by the last owner walking out.
 *   5. **A publish failure does not fail the request.** §2.15 — email is asynchronous
 *      only, and a created invitation reported as a 500 invites a retry and a duplicate.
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
import {
  hashInvitationToken,
  type ControlPlane,
  type Invitation,
  type Membership,
  type Organisation,
  type Role,
  type UserProfile,
} from '@bmscore/control-plane';
import { ConflictError, UnauthorizedError } from '@bmscore/shared';
import type { EmailMessage } from '@bmscore/notifications';
import { buildApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';

const ORG = 'a'.repeat(26);
const NOW = '2026-08-27T00:00:00.000Z';

const OWNER = 'user-owner';
const SECOND_OWNER = 'user-second-owner';
const ADMIN = 'user-admin';
const MEMBER = 'user-member';
/** Has an account, is in no organisation, and is who the invitations are addressed to. */
const INVITEE = 'user-invitee';
/** Also has an account, and is not the invitee — the forwarded-link case. */
const STRANGER = 'user-stranger';

const EMAIL: Record<string, string> = {
  [OWNER]: 'owner@example.test',
  [SECOND_OWNER]: 'second@example.test',
  [ADMIN]: 'admin@example.test',
  [MEMBER]: 'member@example.test',
  [INVITEE]: 'invitee@example.test',
  [STRANGER]: 'stranger@example.test',
};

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
    // Deliberately no email: a Cognito **access** token carries none, so a route that
    // reads one off the verified identity would work here and fail in production.
    return { userId };
  },
};

// --- In-memory control plane ------------------------------------------------

let memberships: Map<string, Membership>;
let invitations: Map<string, Invitation>;
let profiles: Map<string, UserProfile>;
let published: EmailMessage[];
let publishFails: boolean;
/** Every write, in order, so "membership before invitation" is testable. */
let writes: string[];

const membershipKey = (userId: string, organisationId: string) => `${userId}#${organisationId}`;

function membership(userId: string, role: Role): Membership {
  return {
    user_id: userId,
    organisation_id: ORG,
    role,
    email: EMAIL[userId] as string,
    created_at: NOW,
    updated_at: NOW,
  };
}

const controlPlane = {
  organisations: {
    get: async (organisationId: string): Promise<Organisation | undefined> =>
      organisationId === ORG
        ? {
            organisation_id: ORG,
            name: 'Rooibos Logistics',
            created_by: OWNER,
            created_at: NOW,
            updated_at: NOW,
          }
        : undefined,
  },
  memberships: {
    getMembership: async (userId: string, organisationId: string) =>
      memberships.get(membershipKey(userId, organisationId)),
    listForOrganisation: async (organisationId: string) =>
      [...memberships.values()].filter((row) => row.organisation_id === organisationId),
    put: async (row: Membership) => {
      writes.push(`membership:${row.user_id}:${row.role}`);
      memberships.set(membershipKey(row.user_id, row.organisation_id), row);
      return row;
    },
    remove: async (userId: string, organisationId: string) => {
      writes.push(`membership-removed:${userId}`);
      memberships.delete(membershipKey(userId, organisationId));
    },
  },
  users: {
    get: async (userId: string) => profiles.get(userId),
    getByEmail: async (email: string) =>
      [...profiles.values()].find((row) => row.email === email.toLowerCase()),
    batchGet: async (userIds: readonly string[]) => {
      const found = new Map<string, UserProfile>();
      for (const userId of userIds) {
        const profile = profiles.get(userId);
        if (profile) found.set(userId, profile);
      }
      return found;
    },
  },
  invitations: {
    create: async (invitation: Invitation) => {
      writes.push(`invitation:${invitation.invitation_id}`);
      invitations.set(invitation.invitation_id, invitation);
      return invitation;
    },
    get: async (organisationId: string, invitationId: string) => {
      const found = invitations.get(invitationId);
      return found?.organisation_id === organisationId ? found : undefined;
    },
    listForOrganisation: async (organisationId: string) =>
      [...invitations.values()].filter((row) => row.organisation_id === organisationId),
    listForEmail: async (email: string) =>
      [...invitations.values()].filter((row) => row.email === email.toLowerCase()),
    findByTokenHash: async (tokenHash: string) =>
      [...invitations.values()].find((row) => row.token_hash === tokenHash),
    refreshToken: async (input: {
      organisationId: string;
      invitationId: string;
      tokenHash: string;
      expiresAt: string;
      now: string;
    }) =>
      transition(input.invitationId, (row) => ({
        ...row,
        token_hash: input.tokenHash,
        expires_at: input.expiresAt,
        updated_at: input.now,
      })),
    markAccepted: async (input: { invitationId: string; acceptedBy: string; now: string }) =>
      transition(input.invitationId, (row) => {
        writes.push(`invitation-accepted:${input.invitationId}`);
        return {
          ...row,
          status: 'accepted' as const,
          accepted_by: input.acceptedBy,
          accepted_at: input.now,
          updated_at: input.now,
        };
      }),
    markRevoked: async (input: { invitationId: string; revokedBy: string; now: string }) =>
      transition(input.invitationId, (row) => ({
        ...row,
        status: 'revoked' as const,
        revoked_by: input.revokedBy,
        revoked_at: input.now,
        updated_at: input.now,
      })),
  },
} as unknown as ControlPlane;

/** Stands in for the repository's `status = pending` ConditionExpression. */
function transition(invitationId: string, change: (row: Invitation) => Invitation): Invitation {
  const row = invitations.get(invitationId);
  if (!row || row.status !== 'pending') {
    throw new ConflictError('This invitation is no longer pending');
  }
  const updated = change(row);
  invitations.set(invitationId, updated);
  return updated;
}

const userProfiles: UserProfileClient = {
  async getProfile(accessToken: string): Promise<CognitoUserProfile> {
    const userId = accessToken.slice('token-'.length);
    const email = EMAIL[userId];
    if (!email) throw new UnauthorizedError('Invalid or expired token');
    return { userId, email, displayName: `Name of ${userId}` };
  },
  async setDisplayName() {},
};

let app: FastifyInstance;

async function call(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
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

/** Creates an invitation and returns the token, read off the queued email. */
async function invite(
  email = EMAIL[INVITEE] as string,
  role: 'admin' | 'member' = 'member',
  by = OWNER,
) {
  const response = await call('POST', `/api/organisations/${ORG}/invitations`, by, { email, role });
  expect(response.statusCode).toBe(201);

  const message = published.at(-1);
  const inviteUrl = message?.variables?.invite_url as string;
  const token = inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1);
  return {
    token: decodeURIComponent(token),
    invitationId: (response.json() as { invitation: { invitation_id: string } }).invitation
      .invitation_id,
  };
}

beforeEach(async () => {
  writes = [];
  published = [];
  publishFails = false;

  memberships = new Map(
    [membership(OWNER, 'owner'), membership(ADMIN, 'admin'), membership(MEMBER, 'member')].map(
      (row) => [membershipKey(row.user_id, row.organisation_id), row],
    ),
  );
  invitations = new Map();

  profiles = new Map(
    Object.entries(EMAIL).map(([userId, email]) => [
      userId,
      {
        user_id: userId,
        email,
        display_name: `Name of ${userId}`,
        preferences: {},
        created_at: NOW,
        updated_at: NOW,
      } satisfies UserProfile,
    ]),
  );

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
    emailPublisher: {
      publish: async (message: EmailMessage) => {
        if (publishFails) throw new Error('the queue is unreachable');
        published.push(message);
      },
    },
    tenantResolver: new InMemoryTenantRuntimeResolver([
      {
        runtime: RUNTIME,
        // The resolver is asked for the caller's role on every request, so it has to
        // agree with the membership table the routes then write to.
        get members() {
          return Object.fromEntries(
            [...memberships.values()].map((row) => [row.user_id, row.role]),
          );
        },
      },
    ]),
    stage: 'test',
    region: 'af-south-1',
    appUrl: 'https://app.example.test',
    shutdown: async () => {},
  } as unknown as AppContext;

  app = await buildApp(context);
  await app.ready();
});

describe('POST /api/organisations/:id/invitations', () => {
  it('stores only a hash, and puts the token in the email and nowhere else', async () => {
    const response = await call('POST', `/api/organisations/${ORG}/invitations`, OWNER, {
      email: EMAIL[INVITEE],
      role: 'member',
    });

    expect(response.statusCode).toBe(201);
    const body = response.payload;
    const stored = [...invitations.values()][0] as Invitation;

    expect(published).toHaveLength(1);
    const token = String(published[0]?.variables?.invite_url).split('/').at(-1) as string;
    expect(token.length).toBeGreaterThan(20);

    // The row holds the digest of that token, and the response holds neither.
    expect(stored.token_hash).toBe(hashInvitationToken(decodeURIComponent(token)));
    expect(body).not.toContain(token);
    expect(body).not.toContain(stored.token_hash);
    expect(JSON.stringify(stored)).not.toContain(decodeURIComponent(token));
  });

  it('refuses a member, and lets an admin invite a member', async () => {
    const refused = await call('POST', `/api/organisations/${ORG}/invitations`, MEMBER, {
      email: EMAIL[INVITEE],
    });
    expect(refused.statusCode).toBe(403);

    const allowed = await call('POST', `/api/organisations/${ORG}/invitations`, ADMIN, {
      email: EMAIL[INVITEE],
    });
    expect(allowed.statusCode).toBe(201);
  });

  it('will not let an admin mint another admin', async () => {
    const response = await call('POST', `/api/organisations/${ORG}/invitations`, ADMIN, {
      email: EMAIL[INVITEE],
      role: 'admin',
    });
    expect(response.statusCode).toBe(403);
  });

  it('has no way to invite an owner', async () => {
    const response = await call('POST', `/api/organisations/${ORG}/invitations`, OWNER, {
      email: EMAIL[INVITEE],
      role: 'owner',
    });
    expect(response.statusCode).toBe(400);
  });

  it('refuses somebody who is already a member, and a second pending invitation', async () => {
    const already = await call('POST', `/api/organisations/${ORG}/invitations`, OWNER, {
      email: EMAIL[MEMBER],
    });
    expect(already.statusCode).toBe(409);

    await invite();
    const twice = await call('POST', `/api/organisations/${ORG}/invitations`, OWNER, {
      email: EMAIL[INVITEE],
    });
    expect(twice.statusCode).toBe(409);
  });

  it('still creates the invitation when the queue is unreachable', async () => {
    publishFails = true;

    const response = await call('POST', `/api/organisations/${ORG}/invitations`, OWNER, {
      email: EMAIL[INVITEE],
    });

    // §2.15: email is asynchronous only. Reporting a created invitation as a failure
    // would invite a retry, and the retry would collide with the row just written.
    expect(response.statusCode).toBe(201);
    expect(invitations.size).toBe(1);
  });
});

describe('GET /api/invitations/:token', () => {
  it('is readable without a session, and says nothing about the organisation', async () => {
    const { token } = await invite();

    const response = await call('GET', `/api/invitations/${token}`);

    expect(response.statusCode).toBe(200);
    const { invitation } = response.json() as { invitation: Record<string, unknown> };
    expect(invitation.organisation_name).toBe('Rooibos Logistics');
    expect(invitation.email).toBe(EMAIL[INVITEE]);
    // Nothing that would let a stranger enumerate or profile the organisation.
    expect(invitation).not.toHaveProperty('organisation_id');
    expect(invitation).not.toHaveProperty('invitation_id');
    expect(invitation).not.toHaveProperty('token_hash');
  });

  it('is a flat 404 for a token that never existed', async () => {
    const response = await call('GET', `/api/invitations/${'z'.repeat(43)}`);
    expect(response.statusCode).toBe(404);
  });
});

describe('POST /api/invitations/:token/accept', () => {
  it('joins the invited person and spends the invitation', async () => {
    const { token, invitationId } = await invite();

    const response = await call('POST', `/api/invitations/${token}/accept`, INVITEE);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ organisation_id: ORG, role: 'member' });
    expect(memberships.get(membershipKey(INVITEE, ORG))?.role).toBe('member');
    expect(invitations.get(invitationId)?.status).toBe('accepted');
    expect(invitations.get(invitationId)?.accepted_by).toBe(INVITEE);
  });

  it('writes the membership before it spends the invitation', async () => {
    const { token } = await invite();
    writes = [];

    await call('POST', `/api/invitations/${token}/accept`, INVITEE);

    // Reversed, a failure between the two burns the invitation and leaves the person
    // outside with nothing to click.
    expect(writes).toEqual([
      `membership:${INVITEE}:member`,
      expect.stringContaining('invitation-accepted:'),
    ]);
  });

  it('refuses somebody the invitation was not addressed to', async () => {
    const { token, invitationId } = await invite();

    const response = await call('POST', `/api/invitations/${token}/accept`, STRANGER);

    expect(response.statusCode).toBe(403);
    // The message names the address, so the person knows who to sign in as.
    expect(response.json()).toMatchObject({
      error: { message: expect.stringContaining(EMAIL[INVITEE] as string) },
    });
    expect(memberships.has(membershipKey(STRANGER, ORG))).toBe(false);
    expect(invitations.get(invitationId)?.status).toBe('pending');
  });

  it('refuses an unauthenticated caller', async () => {
    const { token } = await invite();
    expect((await call('POST', `/api/invitations/${token}/accept`)).statusCode).toBe(401);
  });

  it('is idempotent for the person who already accepted, and closed to everybody else', async () => {
    const { token } = await invite();
    await call('POST', `/api/invitations/${token}/accept`, INVITEE);

    const again = await call('POST', `/api/invitations/${token}/accept`, INVITEE);
    expect(again.statusCode).toBe(200);

    const someoneElse = await call('POST', `/api/invitations/${token}/accept`, STRANGER);
    expect(someoneElse.statusCode).toBe(409);
  });

  it('refuses a revoked invitation', async () => {
    const { token, invitationId } = await invite();
    await call('DELETE', `/api/organisations/${ORG}/invitations/${invitationId}`, OWNER);

    const response = await call('POST', `/api/invitations/${token}/accept`, INVITEE);
    expect(response.statusCode).toBe(409);
    expect(memberships.has(membershipKey(INVITEE, ORG))).toBe(false);
  });

  it('refuses an expired invitation', async () => {
    const { token, invitationId } = await invite();
    const row = invitations.get(invitationId) as Invitation;
    invitations.set(invitationId, { ...row, expires_at: '2020-01-01T00:00:00.000Z' });

    const response = await call('POST', `/api/invitations/${token}/accept`, INVITEE);
    expect(response.statusCode).toBe(409);
    expect(memberships.has(membershipKey(INVITEE, ORG))).toBe(false);
  });

  it('does not demote somebody who became a member while the invitation was out', async () => {
    const { token } = await invite();

    // Creating an invitation refuses an address that is already a member, so this state
    // is only reachable by the gap the invitation lives in: sent as a member, and by
    // the time it is clicked the person has joined and been promoted by another route.
    memberships.set(membershipKey(INVITEE, ORG), {
      ...membership(INVITEE, 'admin'),
    });

    const response = await call('POST', `/api/invitations/${token}/accept`, INVITEE);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ role: 'admin' });
    expect(memberships.get(membershipKey(INVITEE, ORG))?.role).toBe('admin');
  });
});

describe('resend', () => {
  it('mints a new token and retires the old one', async () => {
    const { token: first, invitationId } = await invite();

    const response = await call(
      'POST',
      `/api/organisations/${ORG}/invitations/${invitationId}/resend`,
      OWNER,
    );
    expect(response.statusCode).toBe(200);

    const second = String(published.at(-1)?.variables?.invite_url).split('/').at(-1) as string;
    expect(decodeURIComponent(second)).not.toBe(first);

    // The old link stops working the moment a new one is sent, which is the whole
    // reason resending mints rather than repeats.
    expect((await call('GET', `/api/invitations/${first}`)).statusCode).toBe(404);
    expect((await call('GET', `/api/invitations/${second}`)).statusCode).toBe(200);
  });

  it('will not resurrect an accepted invitation', async () => {
    const { token, invitationId } = await invite();
    await call('POST', `/api/invitations/${token}/accept`, INVITEE);

    const response = await call(
      'POST',
      `/api/organisations/${ORG}/invitations/${invitationId}/resend`,
      OWNER,
    );
    expect(response.statusCode).toBe(409);
  });
});

describe('members', () => {
  it('is admin-only to read, unlike the directory', async () => {
    expect((await call('GET', `/api/organisations/${ORG}/members`, MEMBER)).statusCode).toBe(403);
    expect((await call('GET', `/api/organisations/${ORG}/members`, ADMIN)).statusCode).toBe(200);
    // The directory, which every member may read, is unaffected.
    expect((await call('GET', `/api/organisations/${ORG}/users`, MEMBER)).statusCode).toBe(200);
  });

  it('reports the owner count, so a UI knows whether removal is offered', async () => {
    const response = await call('GET', `/api/organisations/${ORG}/members`, OWNER);
    expect(response.json()).toMatchObject({ owner_count: 1 });
  });

  it('lets an owner promote a member, and refuses an admin the same', async () => {
    const byOwner = await call('PUT', `/api/organisations/${ORG}/members/${MEMBER}`, OWNER, {
      role: 'admin',
    });
    expect(byOwner.statusCode).toBe(200);
    expect(memberships.get(membershipKey(MEMBER, ORG))?.role).toBe('admin');

    memberships.set(membershipKey(MEMBER, ORG), membership(MEMBER, 'member'));
    const byAdmin = await call('PUT', `/api/organisations/${ORG}/members/${MEMBER}`, ADMIN, {
      role: 'admin',
    });
    expect(byAdmin.statusCode).toBe(403);
  });

  it('will not assign owner through the role route at all', async () => {
    const response = await call('PUT', `/api/organisations/${ORG}/members/${MEMBER}`, OWNER, {
      role: 'owner',
    });
    expect(response.statusCode).toBe(400);
  });

  it('refuses an admin acting on an owner', async () => {
    const demote = await call('PUT', `/api/organisations/${ORG}/members/${OWNER}`, ADMIN, {
      role: 'member',
    });
    expect(demote.statusCode).toBe(403);

    const remove = await call('DELETE', `/api/organisations/${ORG}/members/${OWNER}`, ADMIN);
    expect(remove.statusCode).toBe(403);
    expect(memberships.get(membershipKey(OWNER, ORG))?.role).toBe('owner');
  });

  it('refuses an admin removing another admin', async () => {
    memberships.set(membershipKey(MEMBER, ORG), membership(MEMBER, 'admin'));
    const response = await call('DELETE', `/api/organisations/${ORG}/members/${MEMBER}`, ADMIN);
    expect(response.statusCode).toBe(403);
  });

  it('lets an admin remove a member', async () => {
    const response = await call('DELETE', `/api/organisations/${ORG}/members/${MEMBER}`, ADMIN);
    expect(response.statusCode).toBe(204);
    expect(memberships.has(membershipKey(MEMBER, ORG))).toBe(false);
  });

  it('lets an ordinary member leave without any admin role', async () => {
    const response = await call('DELETE', `/api/organisations/${ORG}/members/${MEMBER}`, MEMBER);
    expect(response.statusCode).toBe(204);
    expect(memberships.has(membershipKey(MEMBER, ORG))).toBe(false);
  });
});

describe('the last owner', () => {
  it('cannot be removed', async () => {
    const response = await call('DELETE', `/api/organisations/${ORG}/members/${OWNER}`, OWNER);
    expect(response.statusCode).toBe(409);
    expect(memberships.get(membershipKey(OWNER, ORG))?.role).toBe('owner');
  });

  it('cannot leave', async () => {
    // The same route, called on oneself. An organisation nobody can administer has no
    // repair path at all — §2.11 declines to invent a platform operator who could.
    const response = await call('DELETE', `/api/organisations/${ORG}/members/${OWNER}`, OWNER);
    expect(response.statusCode).toBe(409);
    expect(memberships.has(membershipKey(OWNER, ORG))).toBe(true);
  });

  it('cannot demote themselves', async () => {
    const response = await call('PUT', `/api/organisations/${ORG}/members/${OWNER}`, OWNER, {
      role: 'admin',
    });
    expect(response.statusCode).toBe(409);
    expect(memberships.get(membershipKey(OWNER, ORG))?.role).toBe('owner');
  });

  it('may step down once there is a second owner', async () => {
    memberships.set(membershipKey(SECOND_OWNER, ORG), membership(SECOND_OWNER, 'owner'));

    const response = await call('DELETE', `/api/organisations/${ORG}/members/${OWNER}`, OWNER);

    expect(response.statusCode).toBe(204);
    expect(memberships.get(membershipKey(SECOND_OWNER, ORG))?.role).toBe('owner');
  });
});

describe('transfer of ownership', () => {
  it('promotes the target first and steps the caller down second', async () => {
    writes = [];

    const response = await call(
      'POST',
      `/api/organisations/${ORG}/members/${ADMIN}/transfer-ownership`,
      OWNER,
    );

    expect(response.statusCode).toBe(200);
    // Ordering is the point: a crash between the two writes must leave two owners,
    // never none.
    expect(writes).toEqual([`membership:${ADMIN}:owner`, `membership:${OWNER}:admin`]);
    expect(memberships.get(membershipKey(ADMIN, ORG))?.role).toBe('owner');
    expect(memberships.get(membershipKey(OWNER, ORG))?.role).toBe('admin');
  });

  it('is refused to an admin', async () => {
    const response = await call(
      'POST',
      `/api/organisations/${ORG}/members/${MEMBER}/transfer-ownership`,
      ADMIN,
    );
    expect(response.statusCode).toBe(403);
    expect(memberships.get(membershipKey(MEMBER, ORG))?.role).toBe('member');
  });

  it('is refused to somebody outside the organisation', async () => {
    const response = await call(
      'POST',
      `/api/organisations/${ORG}/members/${MEMBER}/transfer-ownership`,
      INVITEE,
    );
    expect(response.statusCode).toBe(403);
  });

  it('will not hand an organisation to somebody who is not in it', async () => {
    const response = await call(
      'POST',
      `/api/organisations/${ORG}/members/${INVITEE}/transfer-ownership`,
      OWNER,
    );
    expect(response.statusCode).toBe(404);
    expect(memberships.get(membershipKey(OWNER, ORG))?.role).toBe('owner');
  });
});
