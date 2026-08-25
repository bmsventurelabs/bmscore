/**
 * Everything under `(app)` is organisation-scoped, so the organisation is resolved once
 * here and inherited by each page through `await parent()`. Pages that re-derived it
 * would each need their own copy of the "never trust `?org=`" reasoning.
 */
import { api } from '$lib/server/api';
import { resolveOrganisation } from '$lib/server/organisation';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals, url, cookies }) => {
  const { organisations, selected } = await resolveOrganisation(
    locals,
    url,
    cookies,
    url.pathname + url.search,
  );

  /**
   * The count on the Approvals nav item.
   *
   * Approvals is the one screen where the platform is waiting on the *person* rather
   * than the other way round, and nothing in the UI said so — you had to go and look.
   *
   * Two constraints shape this. It only runs for an `active` tenant, because a
   * provisioning or failed one has no database to ask. And it can never throw: this is
   * the layout, so an exception here takes down every page in the app, including the
   * dashboard whose whole job is to explain that the tenant is not ready yet. A tenant
   * that cannot answer simply has no badge.
   */
  let pendingApprovals = 0;
  if (locals.session && selected.tenant_status === 'active') {
    try {
      const { approvals } = await api.listApprovals(
        locals.session,
        selected.organisation_id,
        'pending',
      );
      pendingApprovals = approvals.length;
    } catch {
      pendingApprovals = 0;
    }
  }

  return { organisations, selected, pendingApprovals };
};
