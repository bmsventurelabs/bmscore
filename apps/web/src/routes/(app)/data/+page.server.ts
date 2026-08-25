import { fail, redirect } from '@sveltejs/kit';
import { ApiRequestError, api, type NewFieldInput, type FieldType } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import { parseFieldRows } from '$lib/field-form';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, parent }) => {
  const session = requireSession(locals.session, url.pathname + url.search);
  const { selected } = await parent();

  if (selected.tenant_status !== 'active') {
    // Nothing to show until the tenant database exists.
    redirect(303, `/dashboard?org=${selected.organisation_id}`);
  }

  const { collections } = await api.listCollections(session, selected.organisation_id);
  return { collections };
};

export const actions: Actions = {
  /**
   * Creates a collection, which runs real DDL in the tenant's database. Field rows
   * arrive as `field.0.name`, `field.0.type`, … — see parseFieldRows.
   */
  create: async ({ locals, request, url, cookies: _cookies }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    const name = String(form.get('name') ?? '').trim();
    if (!name) return fail(400, { error: 'A name is required' });

    let fields: NewFieldInput[];
    try {
      fields = parseFieldRows(form);
    } catch (error) {
      return fail(400, { error: error instanceof Error ? error.message : 'Invalid fields', name });
    }

    try {
      const { collection } = await api.createCollection(session, org, { name, fields });
      redirect(303, `/data/${collection.key}?org=${org}`);
    } catch (error) {
      if (error instanceof ApiRequestError)
        return fail(error.status, { error: error.message, name });
      throw error;
    }
  },

  delete: async ({ locals, request, url }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    const key = String(form.get('key') ?? '');

    try {
      await api.deleteCollection(session, org, key);
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }
    redirect(303, `/data?org=${org}`);
  },
};

export type { FieldType };
