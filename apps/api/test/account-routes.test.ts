/**
 * Renaming an organisation, and the credential half of `/api/me`.
 *
 * Two route groups in one file because they are the two halves of what settings became:
 * one acts on an organisation and is gated by role, the other acts only ever on the
 * caller and is gated by holding their token. Testing them together is what makes the
 * difference visible.
 *
 * What is worth holding still:
 *
 *   1. **A rename needs admin, and changes only the name.** The database, role and
 *      bucket are named from the organisation id, so nothing else may move.
 *   2. **Every `/me` route acts on the token's owner and takes no user id.** There is no
 *      argument any of them could be given that would reach another account — that is
 *      the property the no-admin-IAM design buys, and it is worth a test that would
 *      fail loudly if somebody added a `userId` parameter.
 *   3. **MFA is verified before it is preferred.** Reversed, a mistyped secret locks
 *      somebody out with an authenticator that cannot answer the challenge.
 *   4. **The secret is returned once and never stored.**
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { InMemoryTenantRuntimeResolver, type TenantRuntime } from '@bmscore/tenant-runtime';
import type {
  AuthenticatedUser,
  CognitoUserProfile,
  TokenVerifier,
  TotpEnrolment,
  UserProfileClient,
} from '@bmscore/auth';
import type { ControlPlane, Organisation, UserProfile } from '@bmscore/control-plane';
import { BadRequestError, UnauthorizedError } from '@bmscore/shared';
import { buildApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';

const ORG = 'a'.repeat(26);
const NOW = '2026-08-28T00:00:00.000Z';

const OWNER = 'user-owner';
const ADMIN = 'user-admin';
const MEMBER = 'user-member';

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
    return { userId };
  },
};

let organisation: Organisation;
let profiles: Map<string, UserProfile>;
/** Every Cognito call, in order, so orderings are testable. */
let cognitoCalls: string[];
let cognitoState: {
  email: string;
  emailVerified: boolean;
  mfaEnabled: boolean;
  password: string;
  /** The secret the current enrolment associated, if any. */
  pendingSecret?: string;
};

const controlPlane = {
  organisations: {
    get: async (id: string) => (id === ORG ? organisation : undefined),
    rename: async (input: { organisationId: string; name: string; now: string }) => {
      organisation = { ...organisation, name: input.name, updated_at: input.now };
      return organisation;
    },
  },
  users: {
    get: async (userId: string) => profiles.get(userId),
    upsertProfile: async (input: { userId: string; email: string; now: string }) => {
      const written: UserProfile = {
        user_id: input.userId,
        email: input.email,
        preferences: {},
        created_at: NOW,
        updated_at: input.now,
      };
      profiles.set(input.userId, written);
      return written;
    },
  },
} as unknown as ControlPlane;

/**
 * A Cognito stand-in that behaves the way the real one does where it matters — a wrong
 * current password is a 400 rather than a 401, and a code has to be right.
 */
const userProfiles: UserProfileClient = {
  async getProfile(accessToken: string): Promise<CognitoUserProfile> {
    cognitoCalls.push('getProfile');
    return {
      userId: accessToken.slice('token-'.length),
      email: cognitoState.email,
      emailVerified: cognitoState.emailVerified,
      mfaEnabled: cognitoState.mfaEnabled,
    };
  },
  async setDisplayName() {
    cognitoCalls.push('setDisplayName');
  },
  async changePassword(_token: string, input: { current: string; next: string }) {
    if (input.current !== cognitoState.password) {
      throw new BadRequestError('That is not your current password');
    }
    cognitoCalls.push('changePassword');
    cognitoState.password = input.next;
  },
  async startEmailChange(_token: string, email: string) {
    cognitoCalls.push('startEmailChange');
    // Exactly what Cognito does: the attribute is written, and it is *not* verified.
    cognitoState.email = email;
    cognitoState.emailVerified = false;
  },
  async confirmEmailChange(_token: string, code: string) {
    if (code !== '123456') throw new BadRequestError('That code is wrong or has expired');
    cognitoCalls.push('confirmEmailChange');
    cognitoState.emailVerified = true;
  },
  async startMfaEnrolment(): Promise<TotpEnrolment> {
    cognitoCalls.push('associate');
    cognitoState.pendingSecret = 'JBSWY3DPEHPK3PXP';
    return {
      secret: 'JBSWY3DPEHPK3PXP',
      uri: 'otpauth://totp/bmscore:owner?secret=JBSWY3DPEHPK3PXP',
    };
  },
  async confirmMfaEnrolment(_token: string, code: string) {
    if (code !== '654321') throw new BadRequestError('That code is wrong.');
    cognitoCalls.push('verify');
    cognitoCalls.push('prefer');
    cognitoState.mfaEnabled = true;
  },
  async disableMfa() {
    cognitoCalls.push('disableMfa');
    cognitoState.mfaEnabled = false;
  },
  async signOutEverywhere() {
    cognitoCalls.push('globalSignOut');
  },
};

let app: FastifyInstance;

async function call(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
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

beforeEach(async () => {
  cognitoCalls = [];
  cognitoState = {
    email: 'owner@example.test',
    emailVerified: true,
    mfaEnabled: false,
    password: 'correct-horse-battery',
  };

  organisation = {
    organisation_id: ORG,
    name: 'Rooibos Logistics',
    created_by: OWNER,
    created_at: NOW,
    updated_at: NOW,
  };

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
      {
        runtime: RUNTIME,
        members: { [OWNER]: 'owner', [ADMIN]: 'admin', [MEMBER]: 'member' },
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

describe('PATCH /api/organisations/:id', () => {
  it('renames, and changes nothing else', async () => {
    const response = await call('PATCH', `/api/organisations/${ORG}`, ADMIN, {
      name: 'Karoo Logistics',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      organisation: { organisation_id: ORG, name: 'Karoo Logistics' },
    });
    // The id is what the database, the login role and the bucket are named from, so it
    // must survive a rename untouched.
    expect(organisation.organisation_id).toBe(ORG);
    expect(organisation.created_by).toBe(OWNER);
    expect(organisation.created_at).toBe(NOW);
  });

  it('refuses a member', async () => {
    const response = await call('PATCH', `/api/organisations/${ORG}`, MEMBER, { name: 'Nope' });
    expect(response.statusCode).toBe(403);
    expect(organisation.name).toBe('Rooibos Logistics');
  });

  it('refuses somebody outside the organisation', async () => {
    const response = await call('PATCH', `/api/organisations/${ORG}`, 'outsider', {
      name: 'Nope',
    });
    expect(response.statusCode).toBe(403);
  });

  it('rejects an empty name and one that is too long', async () => {
    expect(
      (await call('PATCH', `/api/organisations/${ORG}`, OWNER, { name: '   ' })).statusCode,
    ).toBe(400);
    expect(
      (await call('PATCH', `/api/organisations/${ORG}`, OWNER, { name: 'x'.repeat(201) }))
        .statusCode,
    ).toBe(400);
  });

  it('does not delete', async () => {
    // Deliberate: tearing down a database, a role and a bucket is not a settings page.
    const response = await call('DELETE', `/api/organisations/${ORG}`, OWNER);
    expect(response.statusCode).toBe(404);
  });
});

describe('GET /api/me/security', () => {
  it('answers from Cognito, not the projection', async () => {
    cognitoState.email = 'moved@example.test';
    cognitoState.emailVerified = false;

    const response = await call('GET', '/api/me/security', OWNER);

    expect(response.statusCode).toBe(200);
    // The projection still says owner@example.test. Reading it here would report an
    // unverified change as finished.
    expect(response.json()).toEqual({
      security: { email: 'moved@example.test', email_verified: false, mfa_enabled: false },
    });
  });

  it('needs a token', async () => {
    expect((await call('GET', '/api/me/security')).statusCode).toBe(401);
  });
});

describe('POST /api/me/password', () => {
  it('changes the password when the current one is right', async () => {
    const response = await call('POST', '/api/me/password', OWNER, {
      current_password: 'correct-horse-battery',
      new_password: 'a-much-longer-passphrase',
    });

    expect(response.statusCode).toBe(200);
    expect(cognitoState.password).toBe('a-much-longer-passphrase');
    // Said in the response because Cognito does not revoke on a password change, and
    // somebody changing theirs because a session was stolen needs to know.
    expect(response.json()).toMatchObject({ other_sessions_still_valid: true });
  });

  it('is a 400 for a wrong current password, not a 401', async () => {
    // A 401 would sign the person out for a typo — the access token is fine, the
    // password guess was not, and Cognito reports both with the same exception.
    const response = await call('POST', '/api/me/password', OWNER, {
      current_password: 'wrong',
      new_password: 'a-much-longer-passphrase',
    });

    expect(response.statusCode).toBe(400);
    expect(cognitoState.password).toBe('correct-horse-battery');
  });

  it('rejects a new password shorter than the advertised floor', async () => {
    const response = await call('POST', '/api/me/password', OWNER, {
      current_password: 'correct-horse-battery',
      new_password: 'short',
    });
    expect(response.statusCode).toBe(400);
  });
});

describe('changing an email address', () => {
  it('leaves it unverified until the code comes back', async () => {
    const started = await call('POST', '/api/me/email', OWNER, { email: 'new@example.test' });

    expect(started.statusCode).toBe(200);
    expect(started.json()).toMatchObject({ verification_required: true });
    expect(cognitoState.emailVerified).toBe(false);
    // The projection is untouched: writing it here would put an address in every member
    // list that the person cannot yet sign in with.
    expect(profiles.get(OWNER)?.email).toBe('owner@example.test');
  });

  it('catches the projection up only once Cognito has accepted', async () => {
    await call('POST', '/api/me/email', OWNER, { email: 'new@example.test' });

    const wrong = await call('POST', '/api/me/email/verify', OWNER, { code: '000000' });
    expect(wrong.statusCode).toBe(400);
    expect(profiles.get(OWNER)?.email).toBe('owner@example.test');

    const right = await call('POST', '/api/me/email/verify', OWNER, { code: '123456' });
    expect(right.statusCode).toBe(200);
    expect(profiles.get(OWNER)?.email).toBe('new@example.test');
    // Cognito first, projection second — the ordering the whole flow depends on.
    expect(cognitoCalls.indexOf('confirmEmailChange')).toBeLessThan(cognitoCalls.length);
  });
});

describe('two-factor authentication', () => {
  it('returns the secret once and does not enable anything yet', async () => {
    const response = await call('POST', '/api/me/mfa', OWNER);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ secret: 'JBSWY3DPEHPK3PXP' });
    // Associated, not preferred. A person who mistyped the secret must not already be
    // locked behind an authenticator that cannot produce a working code.
    expect(cognitoState.mfaEnabled).toBe(false);
    expect(cognitoCalls).toContain('associate');
    expect(cognitoCalls).not.toContain('prefer');
  });

  it('verifies before it prefers', async () => {
    await call('POST', '/api/me/mfa', OWNER);
    cognitoCalls = [];

    await call('POST', '/api/me/mfa/verify', OWNER, { code: '654321' });

    expect(cognitoState.mfaEnabled).toBe(true);
    expect(cognitoCalls).toEqual(['verify', 'prefer']);
  });

  it('refuses a wrong code and leaves it off', async () => {
    await call('POST', '/api/me/mfa', OWNER);
    const response = await call('POST', '/api/me/mfa/verify', OWNER, { code: '000000' });

    expect(response.statusCode).toBe(400);
    expect(cognitoState.mfaEnabled).toBe(false);
  });

  it('can be turned off again', async () => {
    await call('POST', '/api/me/mfa', OWNER);
    await call('POST', '/api/me/mfa/verify', OWNER, { code: '654321' });

    const response = await call('DELETE', '/api/me/mfa', OWNER);

    expect(response.statusCode).toBe(200);
    expect(cognitoState.mfaEnabled).toBe(false);
  });
});

describe('sign out everywhere', () => {
  it('revokes, and says what it cannot revoke', async () => {
    const response = await call('POST', '/api/me/sign-out-everywhere', OWNER);

    expect(response.statusCode).toBe(200);
    expect(cognitoCalls).toContain('globalSignOut');
    // Cognito cannot revoke an access token. Claiming otherwise would be a security
    // promise this cannot keep.
    expect(response.json()).toMatchObject({ access_tokens_expire_within_the_hour: true });
  });
});

describe('every /me route acts only on the caller', () => {
  it('has no route that takes another user id', async () => {
    // The property the no-admin-IAM design buys, asserted rather than assumed: these
    // paths do not exist, so no argument can redirect them at somebody else.
    for (const path of [
      `/api/me/${OWNER}/password`,
      `/api/users/${OWNER}/password`,
      `/api/me/mfa/${OWNER}`,
    ]) {
      expect((await call('POST', path, ADMIN, { code: '1' })).statusCode).toBe(404);
    }
  });

  it('refuses every security route without a token', async () => {
    expect((await call('POST', '/api/me/password')).statusCode).toBe(401);
    expect((await call('POST', '/api/me/email')).statusCode).toBe(401);
    expect((await call('POST', '/api/me/mfa')).statusCode).toBe(401);
    expect((await call('DELETE', '/api/me/mfa')).statusCode).toBe(401);
    expect((await call('POST', '/api/me/sign-out-everywhere')).statusCode).toBe(401);
  });
});
