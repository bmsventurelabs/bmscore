/**
 * Identity routes — the caller's own profile, and the organisation directory.
 *
 * These are the read side of the `users` projection described on `UserProfileSchema`.
 * Two rules shape the whole file:
 *
 *   **Nothing here is authorisation.** A profile says who someone is; `memberships`
 *   says what they may reach, and remains the only thing that turns a browser-supplied
 *   organisation id into access (§1.3). The directory route therefore resolves the
 *   organisation *first*, exactly like every other organisation-scoped route, and only
 *   then looks anybody up.
 *
 *   **Cognito stays the source of truth for identity.** `PATCH /api/me` writes the
 *   display name to Cognito before it writes the projection, and does so with the
 *   caller's own access token — so the API task needs no admin powers over the user
 *   pool, and the projection can lag but can never hold a name Cognito rejected.
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  UserPreferencesSchema,
  type Membership,
  type Role,
  type UserProfile,
} from '@bmscore/control-plane';
import type { AppContext } from '../context.js';
import { accessTokenOf, requireUser } from '../plugins/auth.js';
import { OBSERVABLE_STATUSES } from './organisations.js';

const UpdateMeBody = z
  .object({
    /**
     * Trimmed, and empty is not a name. `null` is deliberately not accepted: clearing
     * your display name would put the UI back to rendering an id, which is the thing
     * this stage exists to stop.
     */
    display_name: z.string().trim().min(1).max(120).optional(),
    preferences: UserPreferencesSchema.optional(),
  })
  .strict()
  .refine((body) => body.display_name !== undefined || body.preferences !== undefined, {
    message: 'Provide a display name or preferences to change',
  });

/** The caller's own profile. Includes preferences; the directory view does not. */
interface MeView {
  user_id: string;
  email: string | null;
  display_name: string | null;
  preferences: Record<string, unknown>;
  /** What has been accepted, so the shell knows whether to prompt. */
  compliance: Record<string, unknown>;
}

const ChangePasswordBody = z
  .object({
    current_password: z.string().min(1).max(256),
    // Cognito enforces the pool's real policy and rejects with its own message, which
    // is surfaced verbatim. Twelve is the floor the register form already advertises;
    // duplicating the whole policy here would mean two definitions of it.
    new_password: z.string().min(12).max(256),
  })
  .strict();

const ChangeEmailBody = z.object({ email: z.string().trim().toLowerCase().email() }).strict();

const ComplianceBody = z
  .object({
    terms_version: z.string().min(1).max(32).optional(),
    analytics_cookies: z.boolean().optional(),
  })
  .strict()
  .refine(
    (body) => body.terms_version !== undefined || body.analytics_cookies !== undefined,
    { message: 'Provide a terms version or a cookie decision' },
  );

/** Six digits, from an email or an authenticator. Both are the same shape. */
const CodeBody = z.object({ code: z.string().trim().min(4).max(16) }).strict();

/** Another person, as a colleague may see them. */
interface DirectoryUserView {
  user_id: string;
  email: string | null;
  display_name: string | null;
  role: Role;
  joined_at: string;
}

export const userRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };

    /**
     * The caller's own profile.
     *
     * Self-healing on purpose. A user who registered before the projection table
     * existed — or one whose PostConfirmation trigger failed, which that trigger is
     * written to survive rather than to prevent — has no row, and the honest recovery
     * is to ask Cognito with the token already in hand and write what comes back. The
     * backfill script under `scripts/` then exists to make *other people's* member
     * lists render such a user before they next sign in, rather than to make this route
     * work at all.
     */
    fastify.get('/me', auth, async (request) => {
      const user = requireUser(request);

      const existing = await context.controlPlane.users.get(user.userId);
      if (existing) return { user: toMeView(existing) };

      return { user: toMeView(await projectFromCognito(context, request)) };
    });

    /**
     * Changes the display name and preferences.
     *
     * Ordering is load-bearing: Cognito first, projection second. Reversed, a name
     * Cognito refuses — too long, or rejected by a future attribute constraint — would
     * already be showing in every member list by the time the failure surfaced, and
     * nothing would ever reconcile it.
     */
    fastify.patch('/me', auth, async (request) => {
      const user = requireUser(request);
      const body = UpdateMeBody.parse(request.body);

      if (body.display_name !== undefined) {
        await context.userProfiles.setDisplayName(accessTokenOf(request), body.display_name);
      }

      // The projection's `email` is not the caller's to change here — changing an email
      // is a Cognito flow with its own verification, which Stage 5 owns — but an upsert
      // has to supply one. Prefer the row that exists, and fall back to Cognito for the
      // first write of a profile that has never been projected.
      const existing = await context.controlPlane.users.get(user.userId);
      const email = existing?.email ?? (await cognitoProfile(context, request)).email;

      if (!email) {
        // Unreachable on a pool where email is a required attribute, but writing a row
        // with no email would put an unparseable item in the table rather than fail
        // here, where the caller can see it.
        throw new Error('Cannot write a profile for a user with no email address');
      }

      const profile = await context.controlPlane.users.upsertProfile({
        userId: user.userId,
        email,
        displayName: body.display_name,
        preferences: body.preferences,
        now: new Date().toISOString(),
      });

      request.log.info(
        { user_id: user.userId, named: body.display_name !== undefined },
        'profile updated',
      );

      return { user: toMeView(profile) };
    });

    /**
     * Security — the credential half of a person's settings.
     *
     * Every route below is authorised by **the caller's own access token**, handed to
     * Cognito's token-authorised API. The task holds no admin powers over the user pool
     * (see `user-profile-client.ts`), so there is no argument any of these could be
     * given that would make them act on somebody else's account. That is the property
     * worth keeping when adding to this group.
     *
     * None of them touch the `users` projection: a password, an authenticator and a
     * verified address are identity, and identity lives in Cognito. The projection
     * holds what a *screen* needs, and `GET /me` re-reads it from Cognito anyway.
     */
    fastify.get('/me/security', auth, async (request) => {
      const cognito = await context.userProfiles.getProfile(accessTokenOf(request));
      return {
        security: {
          email: cognito.email ?? null,
          email_verified: cognito.emailVerified ?? false,
          mfa_enabled: cognito.mfaEnabled ?? false,
        },
      };
    });

    /**
     * Changes the password.
     *
     * The current password is required — an access token lifted from a browser must
     * not be enough to lock somebody out of their own account. Note what this does
     * *not* do: existing sessions survive, because Cognito does not revoke on a
     * password change. Somebody changing it because they fear a stolen session needs
     * `sign-out-everywhere` too, and the response says so.
     */
    fastify.post('/me/password', auth, async (request) => {
      const body = ChangePasswordBody.parse(request.body);
      await context.userProfiles.changePassword(accessTokenOf(request), {
        current: body.current_password,
        next: body.new_password,
      });

      request.log.info({ user_id: requireUser(request).userId }, 'password changed');
      return { changed: true, other_sessions_still_valid: true };
    });

    /**
     * Starts an email change. Cognito emails a code to the **new** address.
     *
     * Nothing is settled until the code comes back: the attribute is written but
     * unverified, and sign-in keeps using the old address. The projection is
     * deliberately left alone until `confirm` — writing the new address here would put
     * an address in every member list that the person cannot yet sign in with.
     */
    fastify.post('/me/email', auth, async (request) => {
      const body = ChangeEmailBody.parse(request.body);
      await context.userProfiles.startEmailChange(accessTokenOf(request), body.email);

      request.log.info({ user_id: requireUser(request).userId }, 'email change started');
      return { pending_email: body.email, verification_required: true };
    });

    /**
     * Confirms the email change, then catches the projection up.
     *
     * Cognito first, projection second — the same ordering `PATCH /me` uses and for the
     * same reason. Here it matters more: the projection's `email` is what a member list
     * renders and what `getByEmail` answers an invitation with, so writing it before
     * Cognito had accepted the change would make an unverified address look like an
     * account.
     */
    fastify.post('/me/email/verify', auth, async (request) => {
      const user = requireUser(request);
      const body = CodeBody.parse(request.body);

      await context.userProfiles.confirmEmailChange(accessTokenOf(request), body.code);

      const cognito = await context.userProfiles.getProfile(accessTokenOf(request));
      if (!cognito.email)
        throw new Error('Cognito confirmed an email change and returned no email');

      const profile = await context.controlPlane.users.upsertProfile({
        userId: user.userId,
        email: cognito.email,
        now: new Date().toISOString(),
      });

      request.log.info({ user_id: user.userId }, 'email change confirmed');
      return { user: toMeView(profile) };
    });

    /**
     * Associates an authenticator, returning the secret **once**.
     *
     * Not yet in force: MFA is switched on by `POST /me/mfa/verify`, once a code proves
     * the secret actually reached an app that can produce one. Calling this twice
     * simply produces a new secret and abandons the old, which is the recovery for
     * "I closed the page before scanning".
     */
    fastify.post('/me/mfa', auth, async (request) => {
      const user = requireUser(request);
      const cognito = await context.userProfiles.getProfile(accessTokenOf(request));
      const enrolment = await context.userProfiles.startMfaEnrolment(
        accessTokenOf(request),
        cognito.email ?? user.userId,
      );

      request.log.info({ user_id: user.userId }, 'mfa enrolment started');
      // The secret is in the body and nowhere else — not logged, not stored, and gone
      // from this platform the moment the response is written.
      return { secret: enrolment.secret, uri: enrolment.uri };
    });

    fastify.post('/me/mfa/verify', auth, async (request) => {
      const body = CodeBody.parse(request.body);
      await context.userProfiles.confirmMfaEnrolment(accessTokenOf(request), body.code);

      request.log.info({ user_id: requireUser(request).userId }, 'mfa enabled');
      return { mfa_enabled: true };
    });

    fastify.delete('/me/mfa', auth, async (request) => {
      await context.userProfiles.disableMfa(accessTokenOf(request));

      // Warn, not info: turning off a second factor is the kind of thing somebody asks
      // about afterwards, and Stage 9's audit reader has no view of Cognito at all.
      request.log.warn({ user_id: requireUser(request).userId }, 'mfa disabled');
      return { mfa_enabled: false };
    });

    /**
     * Revokes every refresh token, on every device.
     *
     * Including this one — the caller is signed out too, which is the honest reading of
     * "everywhere" and stops somebody believing the device they are holding was spared.
     * Access tokens already issued live out their hour; Cognito cannot revoke one, and
     * saying otherwise would be a security claim this cannot keep.
     */
    fastify.post('/me/sign-out-everywhere', auth, async (request) => {
      await context.userProfiles.signOutEverywhere(accessTokenOf(request));

      request.log.warn({ user_id: requireUser(request).userId }, 'signed out of every session');
      return { signed_out: true, access_tokens_expire_within_the_hour: true };
    });

    /**
     * Records a terms acceptance or a cookie decision.
     *
     * Separate from `PATCH /me` on purpose. That route replaces preferences wholesale —
     * which is what makes "unset this" expressible — and an acceptance sharing that
     * shape would be silently erased by somebody saving a timezone. These are a record
     * that something happened, not a setting, and the repository merges rather than
     * replaces them.
     *
     * The timestamps are the server's, never the caller's. A client-supplied
     * `accepted_at` is a client-supplied fact about a legal event.
     */
    fastify.post('/me/compliance', auth, async (request) => {
      const user = requireUser(request);
      const body = ComplianceBody.parse(request.body);
      const now = new Date().toISOString();

      const profile = await context.controlPlane.users.recordCompliance({
        userId: user.userId,
        compliance: {
          ...(body.terms_version === undefined
            ? {}
            : { terms_version: body.terms_version, terms_accepted_at: now }),
          ...(body.analytics_cookies === undefined
            ? {}
            : { analytics_cookies: body.analytics_cookies, cookies_decided_at: now }),
        },
        now,
      });

      request.log.info(
        {
          user_id: user.userId,
          terms: body.terms_version ?? null,
          analytics_cookies: body.analytics_cookies ?? null,
        },
        'compliance recorded',
      );

      return { compliance: profile.compliance };
    });

    /**
     * The organisation's directory: everyone the caller shares this organisation with.
     *
     * Readable by any member, not only an admin. That is the point of the stage — a
     * `user` field cell, an approval decision and an audit row all have to render a
     * person, and every one of those is looked at by ordinary members. It exposes
     * nothing a member could not already infer: they are in this organisation, and so
     * is everyone listed.
     *
     * Observable rather than active statuses, because this is a control-plane read.
     * Refusing to name a colleague while the tenant's database is still provisioning
     * would fail a screen for a reason that has nothing to do with it.
     */
    fastify.get<{ Params: { organisationId: string } }>(
      '/organisations/:organisationId/users',
      auth,
      async (request) => {
        const user = requireUser(request);
        await context.tenantResolver.resolve(user.userId, request.params.organisationId, {
          allowStatuses: OBSERVABLE_STATUSES,
        });

        const memberships = await context.controlPlane.memberships.listForOrganisation(
          request.params.organisationId,
        );

        // One BatchGetItem for the whole list rather than a lookup per row — and a
        // membership whose projection row is missing is still returned, carrying
        // whatever the membership itself knows. A directory that omitted people would
        // be worse than one that names some of them by id.
        const profiles = await context.controlPlane.users.batchGet(
          memberships.map((membership) => membership.user_id),
        );

        const users = memberships
          .map((membership) => toDirectoryView(membership, profiles.get(membership.user_id)))
          .sort(byDisplayedName);

        return { users };
      },
    );
  };

/**
 * Reads Cognito with the caller's own token and writes the projection from it.
 *
 * The email is Cognito's, never the request's: a caller cannot name themselves into
 * somebody else's row, because the key is the `sub` the verified token carries.
 */
async function projectFromCognito(
  context: AppContext,
  request: FastifyRequest,
): Promise<UserProfile> {
  const user = requireUser(request);
  const cognito = await cognitoProfile(context, request);
  const email = cognito.email;

  if (!email) {
    // No email, nothing writable — but the caller still gets their id and whatever name
    // Cognito holds, so a profile menu renders rather than the whole page failing.
    request.log.warn({ user_id: user.userId }, 'cognito user has no email; profile not projected');
    const now = new Date().toISOString();
    return {
      user_id: user.userId,
      email: '',
      ...(cognito.displayName ? { display_name: cognito.displayName } : {}),
      preferences: {},
      compliance: {},
      created_at: now,
      updated_at: now,
    };
  }

  request.log.info({ user_id: user.userId }, 'projecting user profile from cognito');

  return context.controlPlane.users.upsertProfile({
    userId: user.userId,
    email,
    displayName: cognito.displayName,
    now: new Date().toISOString(),
  });
}

async function cognitoProfile(context: AppContext, request: FastifyRequest) {
  const user = requireUser(request);
  const cognito = await context.userProfiles.getProfile(accessTokenOf(request));
  // The verified token's `sub` is the identity; anything else Cognito returns about
  // *who* this is would be a second answer to a settled question.
  return { ...cognito, userId: user.userId, email: cognito.email ?? user.email };
}

function toMeView(profile: UserProfile): MeView {
  return {
    user_id: profile.user_id,
    email: profile.email === '' ? null : profile.email,
    display_name: profile.display_name ?? null,
    preferences: profile.preferences,
    compliance: profile.compliance,
  };
}

function toDirectoryView(membership: Membership, profile?: UserProfile): DirectoryUserView {
  return {
    user_id: membership.user_id,
    // The membership's own copy of the email is the fallback: it was written at join
    // time and is the only thing known about a user the projection has not reached.
    email: profile?.email ?? membership.email ?? null,
    display_name: profile?.display_name ?? null,
    role: membership.role,
    joined_at: membership.created_at,
  };
}

/** Alphabetical by whatever the client will actually show, so the order matches. */
function byDisplayedName(a: DirectoryUserView, b: DirectoryUserView): number {
  const label = (view: DirectoryUserView) => view.display_name ?? view.email ?? view.user_id;
  return label(a).localeCompare(label(b));
}
