import { fail, redirect } from '@sveltejs/kit';
import { ApiRequestError, api } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, parent }) => {
  const session = requireSession(locals.session, url.pathname + url.search);
  const { selected } = await parent();

  // Installation connects to the tenant database, so there is nothing to offer until
  // the tenant is up. The dashboard is where provisioning progress is shown.
  if (selected.tenant_status !== 'active') {
    redirect(303, `/dashboard?org=${selected.organisation_id}`);
  }

  const { templates } = await api.listTemplates(session, selected.organisation_id);
  return { templates, role: selected.role };
};

export const actions: Actions = {
  install: async ({ locals, request, url }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    const templateKey = String(form.get('templateKey') ?? '').trim();
    if (!templateKey) return fail(400, { error: 'No template selected' });

    try {
      await api.installTemplate(session, org, templateKey);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        return fail(error.status, { error: error.message, templateKey });
      }
      throw error;
    }

    // No redirect: the page re-loads in place and picks up the new status, which on
    // AWS is still `installing` and on local is already `installed`.
    return { installed: templateKey };
  },
};
