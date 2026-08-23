/**
 * Dashboard — the end of Phase 1's acceptance flow (plan.md lines 2250-2252).
 *
 * When the selected organisation is `active`, this page calls the API's dashboard
 * endpoint, which resolves the tenant runtime and reads from that tenant's own
 * database. What renders is therefore evidence that the whole chain works, not a
 * placeholder.
 */
import { redirect } from '@sveltejs/kit';
import {
  ApiRequestError,
  api,
  type DashboardView,
  type OrganisationSummary,
} from '$lib/server/api';
import { setCurrentOrganisation } from '$lib/server/session';
import { requireSession } from '$lib/server/guard';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, cookies }) => {
  const session = requireSession(locals.session, '/dashboard');

  const { organisations } = await api.listOrganisations(session);
  if (organisations.length === 0) redirect(303, '/organisations/new');

  // The query parameter is a convenience for choosing which org to display. It is not
  // trusted: the API re-verifies membership on every call it backs (plan.md line 2091),
  // so a forged id yields a denial, not another tenant's data.
  const requested = url.searchParams.get('org') ?? session.organisationId;
  const selected: OrganisationSummary =
    organisations.find((org) => org.organisation_id === requested) ?? organisations[0]!;

  if (selected.organisation_id !== session.organisationId) {
    setCurrentOrganisation(cookies, selected.organisation_id);
  }

  let dashboard: DashboardView | null = null;
  let tenantError: string | null = null;

  if (selected.tenant_status === 'active') {
    try {
      dashboard = await api.getDashboard(session, selected.organisation_id);
    } catch (error) {
      // A tenant can be marked active a moment before its endpoint accepts
      // connections; surface it rather than failing the whole page.
      tenantError =
        error instanceof ApiRequestError ? error.message : 'Could not reach the tenant database.';
    }
  }

  return { organisations, selected, dashboard, tenantError };
};
