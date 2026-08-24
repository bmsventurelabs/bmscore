/**
 * Resolves which organisation the current request is for.
 *
 * Phase 1 did this inline in the dashboard's load function. With several org-scoped
 * pages it belongs in one place — not to save typing, but because the surrounding
 * comment matters: the `?org=` parameter and the cookie are conveniences for choosing
 * what to display, never evidence of access. The API re-verifies membership on every
 * call, so a forged value yields a denial rather than another tenant's data
 * (plan.md line 2091).
 */
import { redirect } from '@sveltejs/kit';
import type { Cookies } from '@sveltejs/kit';
import { api, type OrganisationSummary } from './api';
import { setCurrentOrganisation, type Session } from './session';
import { requireSession } from './guard';

export interface ResolvedOrganisation {
  session: Session;
  organisations: OrganisationSummary[];
  selected: OrganisationSummary;
}

export async function resolveOrganisation(
  locals: App.Locals,
  url: URL,
  cookies: Cookies,
  redirectTo: string,
): Promise<ResolvedOrganisation> {
  const session = requireSession(locals.session, redirectTo);

  const { organisations } = await api.listOrganisations(session);
  if (organisations.length === 0) redirect(303, '/organisations/new');

  const requested = url.searchParams.get('org') ?? session.organisationId;
  const selected =
    organisations.find((org) => org.organisation_id === requested) ?? organisations[0]!;

  if (selected.organisation_id !== session.organisationId) {
    setCurrentOrganisation(cookies, selected.organisation_id);
  }

  return { session, organisations, selected };
}
