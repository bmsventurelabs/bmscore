import { ApiRequestError, api, type OrganisationDetail, type UsageView } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, parent }) => {
  const session = requireSession(locals.session, url.pathname + url.search);
  const { selected } = await parent();

  // The layout's `OrganisationSummary` has no capacity policy or usage; both come from
  // their own endpoints. Neither is essential to the page, so a failure degrades the
  // card rather than the whole screen — a tenant can be reachable for one and not the
  // other while it is coming up.
  let detail: OrganisationDetail | null = null;
  let usage: UsageView | null = null;

  const [detailResult, usageResult] = await Promise.allSettled([
    api.getOrganisation(session, selected.organisation_id),
    api.getUsage(session, selected.organisation_id),
  ]);

  if (detailResult.status === 'fulfilled') detail = detailResult.value;
  if (usageResult.status === 'fulfilled') usage = usageResult.value.usage;

  const failed = [detailResult, usageResult].find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  const error =
    failed && failed.reason instanceof ApiRequestError ? failed.reason.message : null;

  return { detail, usage, error };
};
