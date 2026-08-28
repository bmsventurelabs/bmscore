/**
 * Organisation membership: who may change whose role, and the one rule that outranks
 * all of them — an organisation always has an owner.
 *
 * This lives beside the repositories rather than in a route handler because it is the
 * *decision*, and the API is not the only thing that will ever need to make it: an
 * operator script, a future billing hook and Stage 4's settings page all change
 * membership, and three copies of "may I do this?" is how one of them ends up wrong.
 * `memberships.repository.ts` stores rows; this file decides which rows may be written.
 *
 * Two rules, and they compose:
 *
 *   **You may not act on somebody who outranks you.** An admin may promote and remove
 *   members; only an owner may act on an owner. Without this, any admin could remove
 *   every owner and take the organisation, which the role order exists to prevent.
 *
 *   **The last owner may not stop being one.** Removing them, or demoting them, would
 *   leave an organisation nobody can administer — and because §4 rules out a
 *   platform-operator identity (§2.11), there would be no one who could repair it. This
 *   is the only failure in this file that is genuinely unrecoverable, which is why it is
 *   checked twice; see `withOwnerGuard`.
 *
 * `owner` is not assignable. `transferOwnership` is the only way anybody becomes one
 * after an organisation is created, and it takes an owner who is looking at the person
 * they are handing it to — see `InvitableRoleSchema`.
 */
import { ConflictError, ForbiddenError, NotFoundError } from '@bmscore/shared';
import type { ControlPlane } from './control-plane.js';
import { hasAtLeastRole } from './roles.js';
import type { InvitableRole, Membership, Role } from './types.js';

/** What a caller is allowed to know about, and act on. */
export interface MemberActor {
  userId: string;
  role: Role;
}

/**
 * Refuses an act on somebody at least as senior as the actor.
 *
 * `hasAtLeastRole(target, actor)` rather than a strict comparison: two admins must not
 * be able to remove each other, and an owner acting on another owner is deliberately
 * allowed — co-owners are peers, and the last-owner guard is what stops that becoming
 * an orphaned organisation.
 */
function assertOutranks(actor: MemberActor, target: Membership): void {
  if (target.user_id === actor.userId) return;
  if (actor.role === 'owner') return;

  if (hasAtLeastRole(target.role, actor.role)) {
    throw new ForbiddenError('You cannot change a member at or above your own role');
  }
}

async function requireMembership(
  controlPlane: ControlPlane,
  organisationId: string,
  userId: string,
): Promise<Membership> {
  const membership = await controlPlane.memberships.getMembership(userId, organisationId);
  if (!membership) throw new NotFoundError('That person is not a member of this organisation');
  return membership;
}

async function countOwners(controlPlane: ControlPlane, organisationId: string): Promise<number> {
  const memberships = await controlPlane.memberships.listForOrganisation(organisationId);
  return memberships.filter((membership) => membership.role === 'owner').length;
}

/**
 * Runs a change that could remove an owner, and refuses to leave none behind.
 *
 * The check cannot be a DynamoDB condition: "at least one row in this organisation has
 * role owner" is a property of a *query*, not of the item being written, and there is no
 * conditional write that expresses it. So it is checked before — which handles every
 * ordinary case — and then **checked again afterwards and rolled back**, which handles
 * the one it cannot: two owners demoting themselves at the same instant, each seeing the
 * other still in place.
 *
 * The rollback direction is chosen so a race resolves safely rather than correctly. Both
 * racers restore, and the organisation keeps two owners — a surprising outcome for
 * whoever clicked, and a recoverable one. Ending with zero owners would not be
 * recoverable by anybody, which is the asymmetry the whole guard exists for.
 */
async function withOwnerGuard<T>(
  controlPlane: ControlPlane,
  membership: Membership,
  now: string,
  change: () => Promise<T>,
): Promise<T> {
  if (membership.role !== 'owner') return change();

  if ((await countOwners(controlPlane, membership.organisation_id)) <= 1) {
    throw new ConflictError(
      'This is the last owner. Make somebody else an owner first, or transfer ownership.',
    );
  }

  const result = await change();

  if ((await countOwners(controlPlane, membership.organisation_id)) === 0) {
    await controlPlane.memberships.put({ ...membership, updated_at: now });
    throw new ConflictError(
      'This is the last owner. Make somebody else an owner first, or transfer ownership.',
    );
  }

  return result;
}

/**
 * Changes somebody's role to `admin` or `member`.
 *
 * Not to `owner`: that is `transferOwnership`, and keeping the two apart is what makes
 * "how does someone become an owner?" have exactly one answer.
 */
export async function changeMemberRole(
  controlPlane: ControlPlane,
  input: {
    organisationId: string;
    actor: MemberActor;
    targetUserId: string;
    role: InvitableRole;
    now: string;
  },
): Promise<Membership> {
  const membership = await requireMembership(
    controlPlane,
    input.organisationId,
    input.targetUserId,
  );
  assertOutranks(input.actor, membership);

  if (membership.role === input.role) return membership;

  return withOwnerGuard(controlPlane, membership, input.now, () =>
    controlPlane.memberships.put({ ...membership, role: input.role, updated_at: input.now }),
  );
}

/**
 * Removes somebody from an organisation, or lets them leave.
 *
 * The same call serves both: `assertOutranks` returns immediately when the target is the
 * actor, so leaving needs no role at all — and the owner guard still applies, so the
 * last owner cannot leave and orphan the organisation on their way out.
 *
 * **Workspace membership is deliberately left behind.** §2.14 states the reason: a
 * `core.workspace_members` row grants nothing on its own, because the organisation gate
 * is consulted first and now refuses. Deleting them would mean reaching into the
 * tenant's database from a control-plane operation, for a row that is already inert.
 */
export async function removeMember(
  controlPlane: ControlPlane,
  input: {
    organisationId: string;
    actor: MemberActor;
    targetUserId: string;
    now: string;
  },
): Promise<Membership> {
  const membership = await requireMembership(
    controlPlane,
    input.organisationId,
    input.targetUserId,
  );
  assertOutranks(input.actor, membership);

  return withOwnerGuard(controlPlane, membership, input.now, async () => {
    await controlPlane.memberships.remove(input.targetUserId, input.organisationId);
    return membership;
  });
}

/**
 * Hands ownership to another member, and steps down to admin.
 *
 * Ordering is load-bearing, and it is the same reasoning as everywhere else in this
 * repository: **leave every failure in the safe state.** Promoting first means a crash
 * between the two writes leaves two owners; demoting first would leave none, in exactly
 * the window this file exists to close.
 *
 * The outgoing owner becomes an admin rather than being removed. Transferring
 * ownership and leaving are different intents, and doing both because somebody asked
 * for one would be a surprise nobody asked for — they can leave afterwards, and now
 * they safely can.
 */
export async function transferOwnership(
  controlPlane: ControlPlane,
  input: {
    organisationId: string;
    actor: MemberActor;
    targetUserId: string;
    now: string;
  },
): Promise<{ owner: Membership; previousOwner: Membership }> {
  if (input.actor.role !== 'owner') {
    throw new ForbiddenError('Only an owner can transfer ownership');
  }
  if (input.targetUserId === input.actor.userId) {
    throw new ConflictError('You already own this organisation');
  }

  const target = await requireMembership(controlPlane, input.organisationId, input.targetUserId);
  const actor = await requireMembership(controlPlane, input.organisationId, input.actor.userId);

  const owner = await controlPlane.memberships.put({
    ...target,
    role: 'owner',
    updated_at: input.now,
  });

  // No owner guard on this half: the promotion above has already succeeded, so there
  // are two owners at this point and stepping down cannot orphan anything.
  const previousOwner = await controlPlane.memberships.put({
    ...actor,
    role: 'admin',
    updated_at: input.now,
  });

  return { owner, previousOwner };
}
