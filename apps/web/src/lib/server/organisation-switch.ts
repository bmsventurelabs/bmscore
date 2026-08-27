'use server';

import { redirect } from 'next/navigation';
import { setCurrentOrganisation } from './session';

/**
 * Remembers the organisation the user picked, exactly as `switchWorkspaceAction`
 * remembers the workspace — and with exactly as little authority.
 *
 * It stores the id without checking it, deliberately. `resolveOrganisation` only ever
 * selects *out of* the list the API returns, so an unknown or unreachable id falls back
 * to the first organisation the user is actually a member of rather than granting
 * anything. A browser-supplied organisation id is never authorisation.
 *
 * The redirect lands on the organisation dashboard rather than back where the user was:
 * a workspace URL from the previous organisation would not resolve in this one.
 */
export async function switchOrganisationAction(formData: FormData): Promise<void> {
  const organisationId = formData.get('organisation_id');
  if (typeof organisationId === 'string' && organisationId.length > 0) {
    await setCurrentOrganisation(organisationId);
  }
  redirect('/home');
}
