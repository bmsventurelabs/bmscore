import { fail, redirect } from '@sveltejs/kit';
import { ApiRequestError, api } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, parent }) => {
  const session = requireSession(locals.session, url.pathname + url.search);
  const { selected } = await parent();

  if (selected.tenant_status !== 'active') {
    redirect(303, `/dashboard?org=${selected.organisation_id}`);
  }

  // Everything, not just pending: the inbox sorts pending first, and seeing what was
  // recently decided is how someone tells "nobody has looked at this" apart from
  // "somebody already handled it".
  const { approvals } = await api.listApprovals(session, selected.organisation_id);
  return { approvals };
};

export const actions: Actions = {
  decide: async ({ locals, request, url }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    const status = String(form.get('status') ?? '');
    if (status !== 'approved' && status !== 'rejected') {
      return fail(400, { error: 'Choose approve or reject' });
    }

    const note = String(form.get('note') ?? '').trim();

    try {
      await api.decideApproval(session, org, Number(form.get('id')), {
        status,
        ...(note ? { note } : {}),
      });
      return { decided: status };
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }
  },
};
