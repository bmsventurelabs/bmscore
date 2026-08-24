import { fail, redirect } from '@sveltejs/kit';
import { ApiRequestError, api } from '$lib/server/api';
import { setCurrentOrganisation } from '$lib/server/session';
import { requireSession } from '$lib/server/guard';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  requireSession(locals.session, '/organisations/new');
  return {};
};

export const actions: Actions = {
  default: async ({ request, locals, cookies }) => {
    const session = requireSession(locals.session, '/organisations/new');
    const form = await request.formData();
    const name = String(form.get('name') ?? '').trim();

    // Both failure paths carry the same shape so the page can read `form.name`
    // whichever one it got.
    if (!name) return fail(400, { name, error: 'Give your organisation a name.' });

    let organisationId: string;
    try {
      const result = await api.createOrganisation(session, name);
      organisationId = result.organisation.organisation_id;
    } catch (error) {
      const message =
        error instanceof ApiRequestError ? error.message : 'Could not create the organisation.';
      return fail(400, { name, error: message });
    }

    setCurrentOrganisation(cookies, organisationId);
    // Provisioning is asynchronous (plan.md §9) — the dashboard shows its progress.
    redirect(303, `/dashboard?org=${organisationId}`);
  },
};
