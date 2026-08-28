/**
 * Organisation members — the management view, and the three ways a membership changes.
 *
 * This is deliberately *not* the same thing as `GET /organisations/:id/users`. That one
 * is the directory: readable by every member, because a `user` field cell and an
 * approval row have to render a person and are looked at by ordinary members. This one
 * is the administration surface — it requires `admin` or better to read, and everything
 * it can do changes who may reach the organisation.
 *
 * Every decision here is made in `@bmscore/control-plane`'s `members.ts` rather than in
 * these handlers, for one reason: an operator script and Stage 4's settings page will
 * change membership too, and "may I do this?" answered in three places is how one of the
 * three ends up wrong. The handlers resolve the caller, parse the body, and hand both
 * to the decision.
 *
 * **Ownership has exactly one entrance.** `PUT` assigns `admin` or `member` and nothing
 * else; `POST .../transfer-ownership` is the only route that produces an owner, and it
 * demands an owner to call it. Keeping the two apart is what makes "how did this person
 * become an owner?" a question with one answer.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  InvitableRoleSchema,
  canAdministerOrganisation,
  changeMemberRole,
  removeMember,
  transferOwnership,
  type Membership,
  type Role,
  type UserProfile,
} from '@bmscore/control-plane';
import { ForbiddenError } from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { rejectApiKey, requireUser } from '../plugins/auth.js';
import { OBSERVABLE_STATUSES } from './organisations.js';

const PutMemberBody = z
  .object({
    /** `owner` is absent on purpose — see the file header. */
    role: InvitableRoleSchema,
  })
  .strict();

interface MemberView {
  user_id: string;
  email: string | null;
  display_name: string | null;
  role: Role;
  joined_at: string;
  /** Whether this row is the caller's own, so a UI can label "you" without guessing. */
  is_self: boolean;
}

export const memberRoutes = (context: AppContext): FastifyPluginAsync =>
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

    fastify.get<{ Params: { organisationId: string } }>(
      '/organisations/:organisationId/members',
      auth,
      async (request) => {
        const user = requireUser(request);
        await requireAdministrator(context, user.userId, request.params.organisationId);

        const memberships = await context.controlPlane.memberships.listForOrganisation(
          request.params.organisationId,
        );
        const profiles = await context.controlPlane.users.batchGet(
          memberships.map((membership) => membership.user_id),
        );

        const members = memberships
          .map((membership) =>
            toMemberView(membership, profiles.get(membership.user_id), user.userId),
          )
          .sort(byRoleThenName);

        return {
          members,
          // The one number a settings page needs and cannot compute safely from a page
          // of results: it decides whether "remove" is offered on an owner at all.
          owner_count: memberships.filter((membership) => membership.role === 'owner').length,
        };
      },
    );

    /**
     * Changes somebody's role.
     *
     * An upsert in name only: the target must already be a member. Adding a person is
     * an invitation, and letting a `PUT` conjure a membership from a `user_id` would be
     * a way into an organisation that never involved the person joining it.
     */
    fastify.put<{ Params: { organisationId: string; userId: string }; Body: unknown }>(
      '/organisations/:organisationId/members/:userId',
      auth,
      async (request) => {
        const user = requireUser(request);
        const { organisationId, userId } = request.params;
        const role = await requireAdministrator(context, user.userId, organisationId);
        const body = PutMemberBody.parse(request.body);

        if (body.role === 'admin' && role !== 'owner') {
          throw new ForbiddenError('Only an owner can make somebody an administrator');
        }

        const membership = await changeMemberRole(context.controlPlane, {
          organisationId,
          actor: { userId: user.userId, role },
          targetUserId: userId,
          role: body.role,
          now: new Date().toISOString(),
        });

        request.log.info(
          { organisation_id: organisationId, user_id: userId, role: body.role },
          'member role changed',
        );

        const profile = await context.controlPlane.users.get(userId);
        return { member: toMemberView(membership, profile, user.userId) };
      },
    );

    /**
     * Removes a member, or leaves.
     *
     * The same route for both: an ordinary member calling it on themselves is the
     * "leave organisation" of Stage 4's danger zone, and it needs no admin role because
     * leaving is not an administrative act. `removeMember` tells the two apart, and the
     * last-owner guard applies either way — the final owner cannot leave and orphan the
     * organisation on the way out.
     */
    fastify.delete<{ Params: { organisationId: string; userId: string } }>(
      '/organisations/:organisationId/members/:userId',
      auth,
      async (request, reply) => {
        const user = requireUser(request);
        const { organisationId, userId } = request.params;

        const { role } = await context.tenantResolver.resolve(user.userId, organisationId, {
          allowStatuses: OBSERVABLE_STATUSES,
        });

        const leaving = userId === user.userId;
        if (!leaving && !canAdministerOrganisation(role)) {
          throw new ForbiddenError('Requires admin role');
        }

        await removeMember(context.controlPlane, {
          organisationId,
          actor: { userId: user.userId, role },
          targetUserId: userId,
          now: new Date().toISOString(),
        });

        request.log.info(
          { organisation_id: organisationId, user_id: userId, left: leaving },
          leaving ? 'member left the organisation' : 'member removed',
        );

        return reply.status(204).send();
      },
    );

    /**
     * Hands the organisation to somebody else.
     *
     * A route of its own rather than `PUT { role: 'owner' }`, because it is not one
     * write: it promotes the target and steps the caller down, in that order, so a
     * failure between the two leaves two owners rather than none.
     */
    fastify.post<{ Params: { organisationId: string; userId: string } }>(
      '/organisations/:organisationId/members/:userId/transfer-ownership',
      auth,
      async (request) => {
        const user = requireUser(request);
        const { organisationId, userId } = request.params;

        const { role } = await context.tenantResolver.resolve(user.userId, organisationId, {
          allowStatuses: OBSERVABLE_STATUSES,
        });

        const { owner, previousOwner } = await transferOwnership(context.controlPlane, {
          organisationId,
          actor: { userId: user.userId, role },
          targetUserId: userId,
          now: new Date().toISOString(),
        });

        request.log.warn(
          { organisation_id: organisationId, from_user_id: user.userId, to_user_id: userId },
          'organisation ownership transferred',
        );

        const profiles = await context.controlPlane.users.batchGet([
          owner.user_id,
          previousOwner.user_id,
        ]);

        return {
          owner: toMemberView(owner, profiles.get(owner.user_id), user.userId),
          previous_owner: toMemberView(
            previousOwner,
            profiles.get(previousOwner.user_id),
            user.userId,
          ),
        };
      },
    );
  };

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

function toMemberView(
  membership: Membership,
  profile: UserProfile | undefined,
  callerId: string,
): MemberView {
  return {
    user_id: membership.user_id,
    // The membership's own copy is the fallback, exactly as in the directory: it is the
    // only thing known about somebody the projection has not reached.
    email: profile?.email ?? membership.email ?? null,
    display_name: profile?.display_name ?? null,
    role: membership.role,
    joined_at: membership.created_at,
    is_self: membership.user_id === callerId,
  };
}

/** Owners first, then admins, then members; alphabetical within each. */
const ROLE_ORDER: Record<Role, number> = { owner: 0, admin: 1, member: 2 };

function byRoleThenName(a: MemberView, b: MemberView): number {
  const byRole = ROLE_ORDER[a.role] - ROLE_ORDER[b.role];
  if (byRole !== 0) return byRole;
  const label = (view: MemberView) => view.display_name ?? view.email ?? view.user_id;
  return label(a).localeCompare(label(b));
}
