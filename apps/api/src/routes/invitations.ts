/**
 * Invitations — the only way somebody joins an organisation they did not create.
 *
 * Before this stage, `memberships.put` was called from exactly two places: organisation
 * creation, and the dev seed. That is what this file changes, and it is why every rule
 * below is about the same question — *what turns a link into a membership row?*
 *
 * Four properties are load-bearing, and each one is load-bearing in a different place:
 *
 *   **The token is never stored.** The table holds a SHA-256; the plaintext exists in
 *   this process for the length of one request and then only in an inbox. `resend`
 *   therefore mints a new token rather than repeating the old one — there is nothing
 *   left to repeat. See `invitation-token.ts`.
 *
 *   **Accepting is authenticated, and matched against the invited address.** A link is a
 *   bearer credential that travels by email and gets forwarded, so possession alone is
 *   not enough: the caller must be signed in *as the person who was invited*. The email
 *   is read from Cognito with the caller's own access token — not from the JWT, which on
 *   an access-token pool carries no email at all, and not from the projection, which is
 *   allowed to lag.
 *
 *   **The membership is written before the invitation is spent.** Reversed, a failure
 *   between the two leaves somebody holding a consumed invitation and no membership,
 *   which nobody can repair without an admin re-inviting them. This way the failure
 *   leaves a pending invitation and a retryable click.
 *
 *   **Email publication cannot fail the request.** §2.15: email is asynchronous only,
 *   there is no send-and-await, and a queue that is briefly unreachable must not turn a
 *   created invitation into a 500 that invites a retry and a duplicate row. The
 *   invitation exists; `resend` is the recovery, and it is a button somebody can press.
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  InvitableRoleSchema,
  canAdministerOrganisation,
  createInvitationToken,
  describeInvitationTtl,
  hashInvitationToken,
  invitationExpiry,
  isInvitationExpired,
  type Invitation,
  type Role,
} from '@bmscore/control-plane';
import { emailMessage } from '@bmscore/notifications';
import { boundQueryable } from '@bmscore/records';
import { distinctMembers } from '@bmscore/inbox';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  newId,
} from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { accessTokenOf, rejectApiKey, requireUser } from '../plugins/auth.js';
import { OBSERVABLE_STATUSES } from './organisations.js';

const CreateInvitationBody = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    /** `owner` is not offered — see `InvitableRoleSchema`. */
    role: InvitableRoleSchema.default('member'),
  })
  .strict();

/**
 * What an administrator sees in the list.
 *
 * No `token_hash`, and obviously no token. The hash is not a secret worth protecting on
 * its own, but it is also of no use to a screen, and a field that reaches the browser is
 * a field somebody will eventually build something on.
 */
interface InvitationView {
  invitation_id: string;
  email: string;
  role: 'admin' | 'member';
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  invited_by: string;
  invited_by_name: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

/**
 * What somebody holding a link sees before they have signed in.
 *
 * Deliberately thin. Anyone with the token gets this, including whoever an invitation
 * was forwarded to by mistake, so it carries what is needed to decide whether to accept
 * — which organisation, who asked, which address it was sent to — and nothing about the
 * organisation's size, its other members or its data.
 */
interface InvitationPreview {
  organisation_name: string;
  email: string;
  role: 'admin' | 'member';
  invited_by_name: string | null;
  expires_at: string;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
}

export const invitationRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    /**
     * Authenticated **and** interactive.
     *
     * Membership and invitations are not programmatically reachable: a credential that
     * can add a member or mint an invitation is one that revoking does not contain.
     * Composed into the preHandler so the restriction is visible in each route
     * definition rather than buried in a handler body — see `rejectApiKey`.
     */
    const auth = { preHandler: [fastify.requireAuth, rejectApiKey] };

    /**
     * Invites somebody by email.
     *
     * Refuses three things, and the third is the interesting one: an address that is
     * already a member (nothing to do), an address with an invitation already pending
     * (use resend, so a person does not collect links), and an invitation that would
     * grant a role the inviter does not hold — an admin cannot mint an admin, because
     * that is a privilege escalation dressed as a convenience.
     */
    fastify.post<{ Params: { organisationId: string }; Body: unknown }>(
      '/organisations/:organisationId/invitations',
      auth,
      async (request, reply) => {
        const user = requireUser(request);
        const { organisationId } = request.params;
        const role = await requireAdministrator(context, user.userId, organisationId);
        const body = CreateInvitationBody.parse(request.body);

        if (body.role === 'admin' && role !== 'owner') {
          throw new ForbiddenError('Only an owner can invite an administrator');
        }

        const existingAccount = await context.controlPlane.users.getByEmail(body.email);
        if (existingAccount) {
          const membership = await context.controlPlane.memberships.getMembership(
            existingAccount.user_id,
            organisationId,
          );
          if (membership) throw new ConflictError('That person is already a member');
        }

        const invitations = await context.controlPlane.invitations.listForEmail(body.email);
        const pending = invitations.find(
          (invitation) =>
            invitation.organisation_id === organisationId && isPending(invitation, new Date()),
        );
        if (pending) {
          throw new ConflictError(
            'That address already has a pending invitation. Resend it instead.',
          );
        }

        const now = new Date();
        const { token, tokenHash } = createInvitationToken();

        const invitation = await context.controlPlane.invitations.create({
          organisation_id: organisationId,
          invitation_id: newId(),
          email: body.email,
          role: body.role,
          token_hash: tokenHash,
          invited_by: user.userId,
          status: 'pending',
          expires_at: invitationExpiry(now),
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        });

        await publishInvitation(context, request, invitation, token);

        request.log.info(
          {
            organisation_id: organisationId,
            invitation_id: invitation.invitation_id,
            role: invitation.role,
          },
          'invitation created',
        );

        return reply.status(201).send({ invitation: await toView(context, invitation) });
      },
    );

    fastify.get<{ Params: { organisationId: string } }>(
      '/organisations/:organisationId/invitations',
      auth,
      async (request) => {
        const user = requireUser(request);
        await requireAdministrator(context, user.userId, request.params.organisationId);

        const invitations = await context.controlPlane.invitations.listForOrganisation(
          request.params.organisationId,
        );

        // One BatchGetItem for every inviter on the page, rather than a lookup per row.
        const inviters = await context.controlPlane.users.batchGet(
          invitations.map((invitation) => invitation.invited_by),
        );

        const now = new Date();
        return {
          invitations: invitations
            .map((invitation) => ({
              ...toViewWith(invitation, inviters.get(invitation.invited_by)?.display_name ?? null),
              status: displayStatus(invitation, now),
            }))
            // Newest first: an invitation list is read to find what was just sent.
            .sort((a, b) => b.created_at.localeCompare(a.created_at)),
        };
      },
    );

    /**
     * Mints a new token and sends it again.
     *
     * The expiry restarts too. An invitation that has run out of time is exactly the one
     * somebody presses this for, and refusing to extend it would make the button useless
     * in the only case it is wanted.
     */
    fastify.post<{ Params: { organisationId: string; invitationId: string } }>(
      '/organisations/:organisationId/invitations/:invitationId/resend',
      auth,
      async (request) => {
        const user = requireUser(request);
        const { organisationId, invitationId } = request.params;
        await requireAdministrator(context, user.userId, organisationId);

        const existing = await context.controlPlane.invitations.get(organisationId, invitationId);
        if (!existing) throw new NotFoundError('Invitation not found');

        const now = new Date();
        const { token, tokenHash } = createInvitationToken();

        // Conditional on still being pending, so an invitation accepted a moment ago
        // cannot be put back into circulation by a stale list on somebody's screen.
        const invitation = await context.controlPlane.invitations.refreshToken({
          organisationId,
          invitationId,
          tokenHash,
          expiresAt: invitationExpiry(now),
          now: now.toISOString(),
        });

        await publishInvitation(context, request, invitation, token);

        request.log.info(
          { organisation_id: organisationId, invitation_id: invitationId },
          'invitation resent',
        );

        return { invitation: await toView(context, invitation) };
      },
    );

    /**
     * Revokes an invitation.
     *
     * The row survives, marked `revoked`. Deleting it would make "who invited that
     * person, and who called it off?" unanswerable, and the row is the only place either
     * fact is written down.
     */
    fastify.delete<{ Params: { organisationId: string; invitationId: string } }>(
      '/organisations/:organisationId/invitations/:invitationId',
      auth,
      async (request, reply) => {
        const user = requireUser(request);
        const { organisationId, invitationId } = request.params;
        await requireAdministrator(context, user.userId, organisationId);

        const existing = await context.controlPlane.invitations.get(organisationId, invitationId);
        if (!existing) throw new NotFoundError('Invitation not found');

        await context.controlPlane.invitations.markRevoked({
          organisationId,
          invitationId,
          revokedBy: user.userId,
          now: new Date().toISOString(),
        });

        request.log.info(
          { organisation_id: organisationId, invitation_id: invitationId },
          'invitation revoked',
        );

        return reply.status(204).send();
      },
    );

    /**
     * What a link points at — the one unauthenticated route in the API.
     *
     * It has to be. Somebody following an invitation may have no account at all, and the
     * page that asks them to create one has to be able to say which organisation they
     * are being asked to join, and at which address. Authenticating first would mean
     * showing a stranger a sign-in form with no explanation of why.
     *
     * The token is the whole credential here, which is what bounds the response: see
     * `InvitationPreview`. A bad token is a flat 404 — not "expired", not "revoked" —
     * because distinguishing those for an unauthenticated caller would turn this into an
     * oracle for which tokens have ever existed.
     */
    fastify.get<{ Params: { token: string } }>('/invitations/:token', async (request) => {
      const invitation = await findByToken(context, request.params.token);
      if (!invitation) throw new NotFoundError('Invitation not found');

      const [organisation, inviter] = await Promise.all([
        context.controlPlane.organisations.get(invitation.organisation_id),
        context.controlPlane.users.get(invitation.invited_by),
      ]);

      const preview: InvitationPreview = {
        organisation_name: organisation?.name ?? 'an organisation',
        email: invitation.email,
        role: invitation.role,
        invited_by_name: inviter?.display_name ?? null,
        expires_at: invitation.expires_at,
        status: displayStatus(invitation, new Date()),
      };

      return { invitation: preview };
    });

    /**
     * Turns an invitation into a membership.
     *
     * The order of the checks is the order of what they cost to get wrong: the token
     * must resolve, the invitation must still be live, and the caller must be the person
     * it was addressed to. Only then is anything written.
     */
    fastify.post<{ Params: { token: string } }>(
      '/invitations/:token/accept',
      auth,
      async (request) => {
        const user = requireUser(request);
        const invitation = await findByToken(context, request.params.token);
        if (!invitation) throw new NotFoundError('Invitation not found');

        const now = new Date();
        if (invitation.status === 'revoked') {
          throw new ConflictError('This invitation was withdrawn');
        }
        if (invitation.status === 'accepted') {
          // Not an error if it was *this* caller who accepted it — a double click, or a
          // reload of the accept page, should land somewhere sensible rather than on a
          // failure for something that already worked.
          if (invitation.accepted_by === user.userId) {
            return { organisation_id: invitation.organisation_id, role: invitation.role };
          }
          throw new ConflictError('This invitation has already been used');
        }
        if (isInvitationExpired(invitation.expires_at, now)) {
          throw new ConflictError('This invitation has expired. Ask for a new one.');
        }

        // Cognito, not the token and not the projection. An access token carries no
        // email at all on this pool, and the projection is explicitly allowed to lag —
        // neither is a safe basis for "are you the person this was sent to?".
        const account = await context.userProfiles.getProfile(accessTokenOf(request));
        const callerEmail = account.email?.trim().toLowerCase();

        if (!callerEmail || callerEmail !== invitation.email.toLowerCase()) {
          request.log.warn(
            {
              organisation_id: invitation.organisation_id,
              invitation_id: invitation.invitation_id,
              user_id: user.userId,
            },
            'invitation accept refused: signed in as somebody else',
          );
          throw new ForbiddenError(
            `This invitation was sent to ${invitation.email}. Sign in as that person to accept it.`,
          );
        }

        const existing = await context.controlPlane.memberships.getMembership(
          user.userId,
          invitation.organisation_id,
        );

        // Membership first, invitation second — see the file header. An already-present
        // membership is left exactly as it is: somebody who is already an admin must not
        // be quietly demoted to member by accepting an old invitation.
        if (!existing) {
          await context.controlPlane.memberships.put({
            user_id: user.userId,
            organisation_id: invitation.organisation_id,
            role: invitation.role,
            email: callerEmail,
            created_at: now.toISOString(),
            updated_at: now.toISOString(),
          });
        }

        await context.controlPlane.invitations.markAccepted({
          organisationId: invitation.organisation_id,
          invitationId: invitation.invitation_id,
          acceptedBy: user.userId,
          now: now.toISOString(),
        });

        request.log.info(
          {
            organisation_id: invitation.organisation_id,
            invitation_id: invitation.invitation_id,
            user_id: user.userId,
            already_a_member: Boolean(existing),
          },
          'invitation accepted',
        );

        // Only announce a genuine arrival. Somebody who was already a member accepting
        // an old link has not joined anything, and telling the organisation they had
        // would be announcing a non-event.
        if (!existing) {
          await announceJoin(context, request, invitation.organisation_id, user.userId);
        }

        return {
          organisation_id: invitation.organisation_id,
          role: existing?.role ?? invitation.role,
        };
      },
    );
  };

/**
 * Resolves the organisation the way every other organisation-scoped route does, then
 * requires `admin` or better.
 *
 * Going through the resolver rather than reading `memberships` directly is not
 * ceremony: it is the single place a browser-supplied organisation id becomes proven
 * access (§1.3), and a second copy of that check is how one of them ends up subtly
 * different. Observable statuses, because inviting somebody is a control-plane act and
 * has nothing to do with whether the tenant's database has finished provisioning —
 * refusing to invite a colleague for three minutes after signing up would be absurd.
 */
async function requireAdministrator(
  context: AppContext,
  userId: string,
  organisationId: string,
): Promise<Role> {
  const { role } = await context.tenantResolver.resolve(userId, organisationId, {
    allowStatuses: OBSERVABLE_STATUSES,
  });

  if (!canAdministerOrganisation(role)) {
    throw new ForbiddenError('Requires admin role');
  }
  return role;
}

/** Hashes first, so the plaintext never reaches a query, a log or an index. */
async function findByToken(context: AppContext, token: string): Promise<Invitation | undefined> {
  const trimmed = token.trim();
  // A token is 32 random bytes base64url; anything wildly outside that is not worth a
  // round trip, and rejecting it here keeps a nonsense path out of the index.
  if (trimmed.length < 16 || trimmed.length > 256) {
    throw new BadRequestError('Malformed invitation token');
  }
  return context.controlPlane.invitations.findByTokenHash(hashInvitationToken(trimmed));
}

/**
 * Puts the invitation on the notifications queue.
 *
 * Never throws. §2.15 is explicit that email is asynchronous only and that a caller
 * learns the outcome from `email-log` or not at all — so the failure that matters here
 * is not "the mail did not arrive", which this could not detect anyway, but "a created
 * invitation was reported as a failure and retried into a duplicate". The row exists
 * either way, and resend is the recovery.
 */
async function publishInvitation(
  context: AppContext,
  request: FastifyRequest,
  invitation: Invitation,
  token: string,
): Promise<void> {
  try {
    const [organisation, inviter] = await Promise.all([
      context.controlPlane.organisations.get(invitation.organisation_id),
      context.controlPlane.users.get(invitation.invited_by),
    ]);

    await context.emailPublisher.publish(
      emailMessage({
        templateKey: 'organisation.invitation',
        to: invitation.email,
        organisationId: invitation.organisation_id,
        variables: {
          organisation_name: organisation?.name ?? 'an organisation',
          inviter_name: inviter?.display_name ?? inviter?.email ?? 'A colleague',
          invite_url: `${context.appUrl}/invite/${encodeURIComponent(token)}`,
          expires_in: describeInvitationTtl(),
        },
      }),
    );
  } catch (error) {
    request.log.error(
      {
        organisation_id: invitation.organisation_id,
        invitation_id: invitation.invitation_id,
        error,
      },
      'could not queue the invitation email; the invitation exists and can be resent',
    );
  }
}

/**
 * Tells the organisation somebody joined.
 *
 * Best-effort in every direction, and deliberately so. The membership is already
 * written by the time this runs, so nothing here may fail the accept — a person who has
 * joined must not be told they have not because a bell entry could not be stored.
 *
 * Two honest limitations, stated rather than hidden:
 *
 *   **The tenant may not be reachable.** An invitation can be accepted while the
 *   organisation is still provisioning — the invitation routes use `OBSERVABLE_STATUSES`
 *   precisely so that works — and there is no database to write to yet. That accept
 *   simply goes unannounced.
 *
 *   **The recipients come from `core.workspace_members`.** That is the only list of
 *   people the tenant database has; an organisation member who is in no workspace is
 *   invisible to it and will not be told. Reading the control plane's membership list
 *   instead would mean this route resolving DynamoDB *and* PostgreSQL to write one
 *   courtesy row, which is more machinery than the courtesy is worth.
 */
async function announceJoin(
  context: AppContext,
  request: FastifyRequest,
  organisationId: string,
  joinedUserId: string,
): Promise<void> {
  try {
    const { runtime } = await context.tenantResolver.resolve(joinedUserId, organisationId);
    const db = boundQueryable(context.connections, runtime);

    const [organisation, profile, recipients] = await Promise.all([
      context.controlPlane.organisations.get(organisationId),
      context.controlPlane.users.get(joinedUserId),
      distinctMembers(db),
    ]);

    const name = profile?.display_name ?? profile?.email ?? 'Somebody';

    await context.notifications.deliver(
      db,
      recipients
        // Not the person who just joined. "You joined" is not news to them, and it is
        // the first thing they would see in an otherwise empty bell.
        .filter((userId) => userId !== joinedUserId)
        .map((userId) => ({
          // Organisation-level news belongs to no workspace — see migration 0009.
          workspaceId: null,
          userId,
          kind: 'member.joined' as const,
          title: `${name} joined ${organisation?.name ?? 'the organisation'}`,
          body: null,
          link: '/settings/members',
          resourceType: 'membership',
          resourceId: joinedUserId,
          dedupeKey: `joined:${joinedUserId}`,
        })),
      { logger: context.logger },
    );
  } catch (error) {
    request.log.warn(
      { organisation_id: organisationId, user_id: joinedUserId, error },
      'could not announce the new member; the membership itself is unaffected',
    );
  }
}

/** Pending *and* still in date — the state in which an invitation may be accepted. */
function isPending(invitation: Invitation, now: Date): boolean {
  return invitation.status === 'pending' && !isInvitationExpired(invitation.expires_at, now);
}

/**
 * The four states a person sees, from the three the table stores.
 *
 * `expired` is computed rather than stored, so there is no window in which a row says
 * pending and the clock disagrees — and no sweep to write one.
 */
function displayStatus(invitation: Invitation, now: Date): InvitationView['status'] {
  if (invitation.status !== 'pending') return invitation.status;
  return isInvitationExpired(invitation.expires_at, now) ? 'expired' : 'pending';
}

async function toView(context: AppContext, invitation: Invitation): Promise<InvitationView> {
  const inviter = await context.controlPlane.users.get(invitation.invited_by);
  return {
    ...toViewWith(invitation, inviter?.display_name ?? null),
    status: displayStatus(invitation, new Date()),
  };
}

function toViewWith(invitation: Invitation, inviterName: string | null): InvitationView {
  return {
    invitation_id: invitation.invitation_id,
    email: invitation.email,
    role: invitation.role,
    status: invitation.status,
    invited_by: invitation.invited_by,
    invited_by_name: inviterName,
    expires_at: invitation.expires_at,
    created_at: invitation.created_at,
    updated_at: invitation.updated_at,
  };
}
