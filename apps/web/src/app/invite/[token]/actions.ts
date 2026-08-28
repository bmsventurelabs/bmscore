'use server';

import { redirect } from 'next/navigation';
import { api, ApiRequestError } from '@/lib/server/api';
import { readSession, setCurrentOrganisation } from '@/lib/server/session';

export interface AcceptInviteState {
  error?: string;
}

/**
 * Accepts an invitation and lands the user in the organisation they just joined.
 *
 * The token comes from a hidden field rather than from the URL because a Server Action
 * receives a form, not a route — and it is not a secret this page is protecting: the
 * person submitting it has already been shown the invitation it names.
 *
 * No membership check of our own. The API re-verifies everything that matters — that
 * the invitation is live, and that the signed-in account owns the address it was sent
 * to — and this deliberately does not attempt a second opinion. §1.3 says a
 * browser-supplied organisation id is never authorisation; the same holds for an
 * invitation token, and the only place it is judged is the API.
 */
export async function acceptInviteAction(
  _prev: AcceptInviteState,
  formData: FormData,
): Promise<AcceptInviteState> {
  const token = String(formData.get('token') ?? '');
  if (!token) return { error: 'This invitation link is missing its token.' };

  const session = await readSession();
  if (!session) redirect(`/login?next=${encodeURIComponent(`/invite/${token}`)}`);

  let organisationId: string;
  try {
    const result = await api.acceptInvitation(session, token);
    organisationId = result.organisation_id;
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    throw error;
  }

  // Remember it before redirecting, so the dashboard opens on the organisation the
  // person just joined rather than on whichever one they were last looking at.
  await setCurrentOrganisation(organisationId);

  // Outside the try/catch: redirect() signals by throwing, and a catch around it would
  // swallow the redirect and report a generic failure for something that worked.
  redirect('/home');
}
