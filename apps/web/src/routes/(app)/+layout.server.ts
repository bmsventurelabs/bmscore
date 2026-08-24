/**
 * Everything under `(app)` is organisation-scoped, so the organisation is resolved once
 * here and inherited by each page through `await parent()`. Pages that re-derived it
 * would each need their own copy of the "never trust `?org=`" reasoning.
 */
import { resolveOrganisation } from '$lib/server/organisation';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals, url, cookies }) => {
  const { organisations, selected } = await resolveOrganisation(
    locals,
    url,
    cookies,
    url.pathname + url.search,
  );

  return { organisations, selected };
};
