/**
 * Home — the end of Phase 1's acceptance flow (plan.md lines 2250-2252).
 *
 * When the selected organisation is `active`, this page calls the API's dashboard
 * endpoint, which resolves the tenant runtime and reads from that tenant's own
 * database. What renders is therefore evidence that the whole chain works, not a
 * placeholder.
 */
import { ApiRequestError, api, type CollectionView, type DashboardView } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, parent }) => {
  const session = requireSession(locals.session, url.pathname + url.search);
  const { selected } = await parent();

  let dashboard: DashboardView | null = null;
  let collections: CollectionView[] = [];
  let tenantError: string | null = null;

  if (selected.tenant_status === 'active') {
    try {
      [dashboard, { collections }] = await Promise.all([
        api.getDashboard(session, selected.organisation_id),
        api.listCollections(session, selected.organisation_id),
      ]);
    } catch (error) {
      // A tenant can be marked active a moment before its endpoint accepts
      // connections; surface it rather than failing the whole page.
      tenantError =
        error instanceof ApiRequestError ? error.message : 'Could not reach the tenant database.';
    }
  }

  return { dashboard, collections, tenantError };
};
