/**
 * Resolves which organisation the current request is for.
 *
 * The surrounding comment is the point of this file: the requested organisation —
 * whether it arrived as `?org=` or from the cookie — is a convenience for choosing
 * what to display, never evidence of access. The API re-verifies membership on
 * every call, so a forged value yields a denial rather than another tenant's data
 * (plan.md line 2091). That is why `selected` is only ever picked *out of* the
 * list the API just returned, never taken from the caller directly.
 *
 * Two differences from the SvelteKit version, both forced by Next.js:
 *
 *  1. A layout does not receive `searchParams` — only a page does. So the
 *     requested organisation is passed in by the caller rather than read from a
 *     `URL` here. Pages that support `?org=` forward it; the app shell falls back
 *     to the cookie.
 *  2. A Server Component cannot write cookies. Remembering the selection is
 *     therefore an explicit act (`setCurrentOrganisation` from a Server Action or
 *     Route Handler) instead of a side effect of rendering a layout.
 */
import 'server-only';
import { cache } from 'react';
import { redirect } from 'next/navigation';
import { api, type OrganisationSummary } from './api';
import { type Session } from './session';
import { requireSession } from './guard';

export interface ResolvedOrganisation {
  session: Session;
  organisations: OrganisationSummary[];
  selected: OrganisationSummary;
}

/**
 * Deduped per request. Both the app shell and the page inside it need the list,
 * and Next.js has no equivalent of SvelteKit's `parent()` for handing loaded data
 * down a layout — without this they would each call the API for the same answer.
 */
const listOrganisations = cache(async (session: Session) => {
  const { organisations } = await api.listOrganisations(session);
  return organisations;
});

export async function resolveOrganisation(
  redirectTo: string,
  requestedOrganisationId?: string,
): Promise<ResolvedOrganisation> {
  const session = await requireSession(redirectTo);

  const organisations = await listOrganisations(session);
  if (organisations.length === 0) redirect('/organisations/new');

  const requested = requestedOrganisationId ?? session.organisationId;
  const selected =
    organisations.find((org) => org.organisation_id === requested) ?? organisations[0]!;

  return { session, organisations, selected };
}
