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

  const { workflows } = await api.listWorkflows(session, selected.organisation_id);
  return { workflows };
};

/** Derives a stable key from the name, since the key is a SQL-safe identifier. */
function keyFrom(name: string): string {
  const key = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return /^[a-z]/.test(key) ? key : `wf_${key}`;
}

export const actions: Actions = {
  create: async ({ locals, request, url }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    const name = String(form.get('name') ?? '').trim();
    if (!name) return fail(400, { error: 'A name is required' });

    try {
      const { workflow } = await api.createWorkflow(session, org, {
        key: keyFrom(name),
        name,
        description: String(form.get('description') ?? '').trim() || null,
      });
      redirect(303, `/workflows/${workflow.key}?org=${org}`);
    } catch (error) {
      if (error instanceof ApiRequestError)
        return fail(error.status, { error: error.message, name });
      throw error;
    }
  },

  run: async ({ locals, request, url }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    const key = String(form.get('key') ?? '');

    try {
      const result = await api.runWorkflow(session, org, key);
      redirect(303, `/runs/${String(result.runId)}?org=${org}`);
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }
  },
};
