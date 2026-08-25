import { fail, redirect } from '@sveltejs/kit';
import { ApiRequestError, api } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, params, parent }) => {
  const session = requireSession(locals.session, url.pathname + url.search);
  const { selected } = await parent();

  if (selected.tenant_status !== 'active') {
    redirect(303, `/dashboard?org=${selected.organisation_id}`);
  }

  // The step builder needs collection and agent keys to offer as choices — a step that
  // names a collection that does not exist fails only when the workflow runs.
  const [workflow, { collections }, { agents }, { runs }] = await Promise.all([
    api.getWorkflow(session, selected.organisation_id, params.workflowKey),
    api.listCollections(session, selected.organisation_id),
    api.listAgents(session, selected.organisation_id),
    api.listWorkflowRuns(session, selected.organisation_id, params.workflowKey),
  ]);

  return { ...workflow, collections, agents, runs };
};

export const actions: Actions = {
  /**
   * Saves the step list as a new draft version.
   *
   * The definition arrives as JSON from the builder rather than as individual form
   * fields: the step list is a nested, variable-length structure, and flattening it into
   * form field names would mean parsing that naming scheme back on this side.
   */
  save: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    let definition: unknown;
    try {
      definition = JSON.parse(String(form.get('definition') ?? ''));
    } catch {
      return fail(400, { error: 'The workflow could not be read. Try reloading the page.' });
    }

    try {
      const { version } = await api.saveWorkflowDraft(session, org, params.workflowKey, definition);
      return { saved: version.version };
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }
  },

  publish: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    const version = Number(form.get('version'));
    if (!Number.isInteger(version)) return fail(400, { error: 'Save the workflow first.' });

    try {
      await api.publishWorkflow(session, org, params.workflowKey, version);
      return { published: version };
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }
  },

  addTrigger: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();
    const triggerType = String(form.get('trigger_type') ?? '');

    const config: Record<string, unknown> = {};
    const collection = String(form.get('collection') ?? '').trim();
    const expression = String(form.get('schedule_expression') ?? '').trim();
    const fields = String(form.get('fields') ?? '')
      .split(',')
      .map((f) => f.trim())
      .filter(Boolean);

    if (collection) config.collection = collection;
    if (expression) config.schedule_expression = expression;
    if (fields.length > 0) config.fields = fields;

    try {
      await api.createWorkflowTrigger(session, org, params.workflowKey, {
        trigger_type: triggerType,
        config,
      });
      return { triggerAdded: true };
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }
  },

  removeTrigger: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = url.searchParams.get('org') ?? session.organisationId;
    if (!org) return fail(400, { error: 'No organisation selected' });

    const form = await request.formData();

    try {
      await api.deleteWorkflowTrigger(session, org, params.workflowKey, Number(form.get('id')));
      return { triggerRemoved: true };
    } catch (error) {
      if (error instanceof ApiRequestError) return fail(error.status, { error: error.message });
      throw error;
    }
  },
};
