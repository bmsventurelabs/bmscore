'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

/**
 * Every organisation-settings mutation.
 *
 * All of them share one shape — do the call, turn an `ApiRequestError` into a message
 * the person can act on, revalidate — so they share one helper rather than six copies
 * of the same try/catch. The API's refusals are surfaced **verbatim**: they are written
 * to be read ("This is the last owner. Make somebody else an owner first"), and
 * replacing them with "Something went wrong" would throw away the only sentence that
 * tells somebody what to do next.
 *
 * None of these check permissions. The API re-verifies membership and role on every
 * call (§1.3), and a second opinion computed here from a role the browser was handed
 * would be exactly the kind of authorisation-by-UI that invariant rules out. What the
 * pages do with `role` is decide what to *offer*, which is a different question.
 */
export interface SettingsState {
  error?: string;
  ok?: boolean;
  /** Set when an action wants to say something other than "saved". */
  message?: string;
}

async function run(
  path: string,
  operation: (context: Awaited<ReturnType<typeof resolveOrganisation>>) => Promise<SettingsState>,
): Promise<SettingsState> {
  const context = await resolveOrganisation(path);
  try {
    const result = await operation(context);
    revalidatePath(path);
    return result;
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Something went wrong. Please try again.' };
  }
}

// --- General ---------------------------------------------------------------

export async function renameOrganisationAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const name = String(formData.get('name') ?? '').trim();
  if (!name) return { error: 'An organisation name is required.' };
  if (name.length > 200) return { error: 'Name must be 200 characters or fewer.' };

  return run('/settings', async ({ session, selected }) => {
    await api.renameOrganisation(session, selected.organisation_id, name);
    // The name is in the sidebar and the profile menu, both rendered by the layout,
    // so the whole segment has to be revalidated and not only this page.
    revalidatePath('/', 'layout');
    return { ok: true };
  });
}

// --- Members ---------------------------------------------------------------

export async function inviteMemberAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const email = String(formData.get('email') ?? '')
    .trim()
    .toLowerCase();
  const role = String(formData.get('role') ?? 'member') === 'admin' ? 'admin' : 'member';

  if (!email) return { error: 'An email address is required.' };

  return run('/settings/members', async ({ session, selected }) => {
    await api.createInvitation(session, selected.organisation_id, { email, role });
    return {
      ok: true,
      // Deliberately not "invitation sent". §2.15: email is asynchronous only and there
      // is no send-and-await, so claiming delivery would be a promise this cannot keep.
      message: `Invitation created for ${email}.`,
    };
  });
}

export async function resendInvitationAction(formData: FormData): Promise<void> {
  const invitationId = String(formData.get('invitation_id') ?? '');
  if (!invitationId) return;

  const { session, selected } = await resolveOrganisation('/settings/members');
  await api.resendInvitation(session, selected.organisation_id, invitationId).catch(() => undefined);
  revalidatePath('/settings/members');
}

export async function revokeInvitationAction(formData: FormData): Promise<void> {
  const invitationId = String(formData.get('invitation_id') ?? '');
  if (!invitationId) return;

  const { session, selected } = await resolveOrganisation('/settings/members');
  await api.revokeInvitation(session, selected.organisation_id, invitationId).catch(() => undefined);
  revalidatePath('/settings/members');
}

export async function setMemberRoleAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const userId = String(formData.get('user_id') ?? '');
  const role = String(formData.get('role') ?? '') === 'admin' ? 'admin' : 'member';
  if (!userId) return { error: 'Missing member.' };

  return run('/settings/members', async ({ session, selected }) => {
    await api.setMemberRole(session, selected.organisation_id, userId, role);
    return { ok: true };
  });
}

export async function removeMemberAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const userId = String(formData.get('user_id') ?? '');
  if (!userId) return { error: 'Missing member.' };

  return run('/settings/members', async ({ session, selected }) => {
    await api.removeMember(session, selected.organisation_id, userId);
    return { ok: true };
  });
}

export async function transferOwnershipAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const userId = String(formData.get('user_id') ?? '');
  if (!userId) return { error: 'Missing member.' };

  return run('/settings/members', async ({ session, selected }) => {
    await api.transferOwnership(session, selected.organisation_id, userId);
    // The caller is now an admin, and the sidebar's role badge says otherwise until the
    // layout re-renders.
    revalidatePath('/', 'layout');
    return { ok: true, message: 'Ownership transferred. You are now an administrator.' };
  });
}

// --- Workspaces ------------------------------------------------------------

export async function renameWorkspaceSettingAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const name = String(formData.get('name') ?? '').trim();
  const description = String(formData.get('description') ?? '').trim();

  if (!workspaceKey) return { error: 'Missing workspace.' };
  if (!name) return { error: 'A workspace name is required.' };

  return run('/settings/workspaces', async ({ session, selected }) => {
    // The key is never sent: renaming changes the label, not the identity every URL
    // and audit row already points at.
    await api.renameWorkspace(session, selected.organisation_id, workspaceKey, {
      name,
      description,
    });
    revalidatePath('/workspaces');
    return { ok: true };
  });
}

export async function putWorkspaceMemberAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const userId = String(formData.get('user_id') ?? '');
  const raw = String(formData.get('role') ?? 'member');
  const role = raw === 'owner' || raw === 'admin' ? raw : 'member';

  if (!workspaceKey || !userId) return { error: 'Missing workspace or member.' };

  return run('/settings/workspaces', async ({ session, selected }) => {
    await api.putWorkspaceMember(session, selected.organisation_id, workspaceKey, userId, role);
    return { ok: true };
  });
}

export async function removeWorkspaceMemberAction(formData: FormData): Promise<void> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const userId = String(formData.get('user_id') ?? '');
  if (!workspaceKey || !userId) return;

  const { session, selected } = await resolveOrganisation('/settings/workspaces');
  await api
    .removeWorkspaceMember(session, selected.organisation_id, workspaceKey, userId)
    .catch(() => undefined);
  revalidatePath('/settings/workspaces');
}

// --- Sharing ---------------------------------------------------------------

export async function grantShareAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const collectionId = Number(formData.get('collection_id'));
  const granteeWorkspaceKey = String(formData.get('grantee_workspace_key') ?? '');

  if (!Number.isSafeInteger(collectionId) || collectionId <= 0) {
    return { error: 'Choose a table to share.' };
  }
  if (!granteeWorkspaceKey) return { error: 'Choose a workspace to share it with.' };

  return run('/settings/sharing', async ({ session, selected }) => {
    await api.grantShare(session, selected.organisation_id, {
      collection_id: collectionId,
      grantee_workspace_key: granteeWorkspaceKey,
      // A share is a **ceiling, not a grant** (§1.11): effective access is always the
      // AND of what the caller already had and what this allows. Read is the floor
      // worth having — a share that permits nothing is not a share.
      can_read: true,
      can_create: formData.get('can_create') === 'on',
      can_update: formData.get('can_update') === 'on',
      can_delete: formData.get('can_delete') === 'on',
    });
    return { ok: true };
  });
}

export async function revokeShareAction(formData: FormData): Promise<void> {
  const collectionId = Number(formData.get('collection_id'));
  const granteeWorkspaceKey = String(formData.get('grantee_workspace_key') ?? '');
  if (!Number.isSafeInteger(collectionId) || !granteeWorkspaceKey) return;

  const { session, selected } = await resolveOrganisation('/settings/sharing');
  await api
    .revokeShare(session, selected.organisation_id, collectionId, granteeWorkspaceKey)
    .catch(() => undefined);
  revalidatePath('/settings/sharing');
}

// --- Danger zone -----------------------------------------------------------

/**
 * Leaves the organisation.
 *
 * The same route an administrator uses to remove somebody else — `removeMember` tells
 * the two apart, and the last-owner guard applies either way, so the final owner is
 * refused here rather than being allowed to orphan the organisation on their way out.
 *
 * Afterwards there is nowhere sensible to stand: this organisation is gone from the
 * caller's list, and the cookie still names it. `/home` re-resolves and falls back to
 * whatever is left, or to organisation creation if that was the last one.
 */
export async function leaveOrganisationAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const confirmation = String(formData.get('confirm') ?? '').trim();
  const { session, selected } = await resolveOrganisation('/settings/danger');

  if (confirmation !== selected.name) {
    return { error: `Type the organisation's name exactly to confirm: ${selected.name}` };
  }

  try {
    const { user } = await api.getMe(session);
    await api.removeMember(session, selected.organisation_id, user.user_id);
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Could not leave the organisation. Please try again.' };
  }

  revalidatePath('/', 'layout');
  // Outside the try/catch: redirect() signals by throwing.
  redirect('/home');
}
