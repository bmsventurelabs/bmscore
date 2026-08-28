'use server';

import { revalidatePath } from 'next/cache';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export interface HomeInviteState {
  error?: string;
  ok?: boolean;
  message?: string;
}

/**
 * Inviting a colleague from the setup checklist.
 *
 * A separate action from the one on the settings page rather than a shared one, for a
 * reason that is not duplication: this revalidates `/home`, that revalidates
 * `/settings/members`, and a single action would have to know which page called it.
 * The API call is one line; the difference is entirely in what to refresh afterwards.
 *
 * **This works while the organisation is still provisioning**, which is the whole point
 * of offering it during the wait. An invitation is a control-plane row, and Stage 3's
 * routes deliberately resolve against observable rather than active statuses — so a
 * founder can get their team invited during the three minutes Aurora takes to come up,
 * instead of watching a spinner.
 */
export async function inviteFromHomeAction(
  _prev: HomeInviteState,
  formData: FormData,
): Promise<HomeInviteState> {
  const email = String(formData.get('email') ?? '')
    .trim()
    .toLowerCase();
  const role = String(formData.get('role') ?? 'member') === 'admin' ? 'admin' : 'member';

  if (!email) return { error: 'An email address is required.' };

  const { session, selected } = await resolveOrganisation('/home');

  try {
    await api.createInvitation(session, selected.organisation_id, { email, role });
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Could not create the invitation. Please try again.' };
  }

  revalidatePath('/home');
  return {
    ok: true,
    // Not "sent". Email is asynchronous only — there is no send-and-await — so claiming
    // delivery would be a promise this cannot keep.
    message: `Invitation created for ${email}.`,
  };
}
