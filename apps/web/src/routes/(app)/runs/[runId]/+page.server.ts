import { redirect } from '@sveltejs/kit';
import { api } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, params, parent }) => {
  const session = requireSession(locals.session, url.pathname + url.search);
  const { selected } = await parent();

  if (selected.tenant_status !== 'active') {
    redirect(303, `/dashboard?org=${selected.organisation_id}`);
  }

  return api.getWorkflowRun(session, selected.organisation_id, params.runId);
};
