import { fail, redirect } from '@sveltejs/kit';
import { ApiRequestError, api, type PermissionGrantPayload } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, params, parent }) => {
  const session = requireSession(locals.session, url.pathname + url.search);
  const { selected } = await parent();
  const org = selected.organisation_id;

  if (selected.tenant_status !== 'active') redirect(303, `/dashboard?org=${org}`);

  const [{ agent }, { models }, { collections }, { threads }] = await Promise.all([
    api.getAgent(session, org, params.agentKey),
    api.listModels(session, org),
    api.listCollections(session, org),
    api.listThreads(session, org, params.agentKey),
  ]);

  return { agent, models, collections, threads };
};

/**
 * Permission rows arrive as `perm.<collectionKey>.<action>` checkboxes. Only the
 * checked ones are present in the form data, so the payload is rebuilt from the full
 * collection list rather than from what was submitted — an unchecked box has to mean
 * "revoke", and reading only the submitted keys would silently make it mean "leave
 * alone".
 */
function parseGrants(form: FormData, collectionKeys: string[]): PermissionGrantPayload[] {
  return collectionKeys.map((collection) => ({
    collection,
    read: form.get(`perm.${collection}.read`) === 'on',
    create: form.get(`perm.${collection}.create`) === 'on',
    update: form.get(`perm.${collection}.update`) === 'on',
    delete: form.get(`perm.${collection}.delete`) === 'on',
  }));
}

export const actions: Actions = {
  save: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();

    try {
      await api.updateAgent(session, org, params.agentKey, {
        name: String(form.get('name') ?? '').trim(),
        description: String(form.get('description') ?? '').trim() || null,
        instructions: String(form.get('instructions') ?? ''),
        model: String(form.get('model') ?? '').trim(),
        config: { memoryEnabled: form.get('memoryEnabled') === 'on' },
      });

      const collectionKeys = String(form.get('collectionKeys') ?? '')
        .split(',')
        .filter(Boolean);
      await api.setAgentPermissions(
        session,
        org,
        params.agentKey,
        parseGrants(form, collectionKeys),
      );
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }

    return { saved: true };
  },

  publish: async ({ locals, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    try {
      await api.publishAgent(session, org, params.agentKey);
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }
    return { published: true };
  },

  archive: async ({ locals, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    try {
      await api.archiveAgent(session, org, params.agentKey);
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }
    redirect(303, `/agents?org=${org}`);
  },
};
