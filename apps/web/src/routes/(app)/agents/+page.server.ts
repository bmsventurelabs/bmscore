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

  const [{ agents }, { models }] = await Promise.all([
    api.listAgents(session, selected.organisation_id),
    api.listModels(session, selected.organisation_id),
  ]);

  return { agents, models };
};

export const actions: Actions = {
  create: async ({ locals, request, url }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    const name = String(form.get('name') ?? '').trim();
    if (!name) return fail(400, { error: 'A name is required' });

    const model = String(form.get('model') ?? '').trim();

    try {
      const { agent } = await api.createAgent(session, org, {
        name,
        description: String(form.get('description') ?? '').trim() || null,
        instructions: String(form.get('instructions') ?? '').trim(),
        ...(model ? { model } : {}),
      });
      redirect(303, `/agents/${agent.key}?org=${org}`);
    } catch (error) {
      if (error instanceof ApiRequestError)
        return fail(error.status, { error: error.message, name });
      throw error;
    }
  },
};
