/**
 * The grid for one collection, plus every mutation reachable from it.
 *
 * Mutations are SvelteKit form actions rather than browser fetches. That is not a style
 * preference: the access token lives in an httpOnly cookie and is read only on the
 * server, so a client-side call would need somewhere to put the token. Form actions
 * keep the existing trust boundary exactly as Phase 1 drew it.
 */
import { error, fail, redirect } from '@sveltejs/kit';
import { ApiRequestError, api, type CollectionView, type RecordViewData } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { Session } from '$lib/server/session';
import { parseFieldRows, parseRecordValues, queryFromParams } from '$lib/field-form';
import type { Actions, PageServerLoad } from './$types';

/** Candidates offered by a relationship picker. Bounded — this is a picker, not a report. */
const LINK_OPTION_LIMIT = 200;

export interface LinkOption {
  id: string;
  label: string;
}

function organisationOf(url: URL, session: Session): string {
  const org = url.searchParams.get('org') ?? session.organisationId;
  if (!org) error(400, 'No organisation selected');
  return org;
}

export const load: PageServerLoad = async ({ locals, url, params, parent }) => {
  const session = requireSession(locals.session, url.pathname + url.search);
  const { selected } = await parent();
  const org = selected.organisation_id;

  let collection: CollectionView;
  try {
    ({ collection } = await api.getCollection(session, org, params.collectionKey));
  } catch (cause) {
    if (cause instanceof ApiRequestError && cause.status === 404) {
      error(404, `No collection named "${params.collectionKey}"`);
    }
    throw cause;
  }

  const { filters, sort, cursor } = queryFromParams(url.searchParams, collection.fields);

  let page;
  let queryError: string | null = null;
  try {
    page = await api.queryRecords(session, org, collection.key, {
      filters,
      sort,
      cursor,
      limit: 50,
    });
  } catch (cause) {
    // A bad filter should show a message above an empty grid, not a 500 page.
    if (!(cause instanceof ApiRequestError)) throw cause;
    queryError = cause.message;
    page = { records: [], next_cursor: null, has_more: false };
  }

  // The drawer is a query parameter rather than a route so that closing it is a
  // shallow navigation and the grid behind it keeps its filter and cursor.
  const openRecordId = url.searchParams.get('record');
  let openRecord: RecordViewData | null = null;
  let linkOptions: Record<string, LinkOption[]> = {};

  if (openRecordId) {
    if (openRecordId !== 'new') {
      try {
        ({ record: openRecord } = await api.getRecord(session, org, collection.key, openRecordId));
      } catch (cause) {
        if (!(cause instanceof ApiRequestError) || cause.status !== 404) throw cause;
      }
    }
    linkOptions = await loadLinkOptions(session, org, collection);
  }

  // The add-field dialog offers these as relationship targets.
  const { collections } = await api.listCollections(session, org);

  return { collection, collections, page, queryError, openRecord, openRecordId, linkOptions };
};

/**
 * Candidate records for each relationship field, labelled the same way the API labels
 * a resolved link — first text-ish field, falling back to the id.
 */
async function loadLinkOptions(
  session: Session,
  org: string,
  collection: CollectionView,
): Promise<Record<string, LinkOption[]>> {
  const relationshipFields = collection.fields.filter(
    (field) => field.type === 'relationship' && field.related_collection,
  );
  if (relationshipFields.length === 0) return {};

  const entries = await Promise.all(
    relationshipFields.map(async (field) => {
      const target = field.related_collection!;
      const [{ collection: targetCollection }, page] = await Promise.all([
        api.getCollection(session, org, target),
        api.queryRecords(session, org, target, { limit: LINK_OPTION_LIMIT }),
      ]);

      const labelField = targetCollection.fields.find(
        (candidate) => candidate.type === 'text' || candidate.type === 'single_select',
      );

      const options: LinkOption[] = page.records.map((record) => {
        const raw = labelField ? record.fields[labelField.key] : null;
        return {
          id: record.id,
          label: typeof raw === 'string' && raw.length > 0 ? raw : `#${record.id}`,
        };
      });

      return [field.key, options] as const;
    }),
  );

  return Object.fromEntries(entries);
}

/** Runs an API call and turns a well-formed API error into a form failure. */
async function attempt<T>(
  run: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; status: number; message: string }> {
  try {
    return { ok: true, value: await run() };
  } catch (cause) {
    if (cause instanceof ApiRequestError) {
      return { ok: false, status: cause.status, message: cause.message };
    }
    throw cause;
  }
}

export const actions: Actions = {
  createRecord: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = organisationOf(url, session);

    const { collection } = await api.getCollection(session, org, params.collectionKey);
    const form = await request.formData();
    const values = parseRecordValues(form, collection.fields);

    const result = await attempt(() => api.createRecord(session, org, collection.key, values));
    if (!result.ok) return fail(result.status, { error: result.message });

    redirect(303, `/data/${collection.key}?org=${org}&record=${result.value.record.id}`);
  },

  updateRecord: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = organisationOf(url, session);

    const { collection } = await api.getCollection(session, org, params.collectionKey);
    const form = await request.formData();
    const recordId = String(form.get('recordId') ?? '');
    if (!recordId) return fail(400, { error: 'No record specified' });

    const values = parseRecordValues(form, collection.fields);
    const result = await attempt(() =>
      api.updateRecord(session, org, collection.key, recordId, values),
    );
    if (!result.ok) return fail(result.status, { error: result.message });

    return { record: result.value.record };
  },

  deleteRecord: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = organisationOf(url, session);

    const form = await request.formData();
    const recordId = String(form.get('recordId') ?? '');

    const result = await attempt(() =>
      api.deleteRecord(session, org, params.collectionKey, recordId),
    );
    if (!result.ok) return fail(result.status, { error: result.message });

    redirect(303, `/data/${params.collectionKey}?org=${org}`);
  },

  addField: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = organisationOf(url, session);

    const form = await request.formData();
    let fields;
    try {
      fields = parseFieldRows(form);
    } catch (cause) {
      return fail(400, { error: cause instanceof Error ? cause.message : 'Invalid field' });
    }
    const field = fields[0];
    if (!field) return fail(400, { error: 'A field name is required' });

    const result = await attempt(() => api.addField(session, org, params.collectionKey, field));
    if (!result.ok) return fail(result.status, { error: result.message });

    redirect(303, `/data/${params.collectionKey}?org=${org}`);
  },

  deleteField: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = organisationOf(url, session);

    const form = await request.formData();
    const fieldKey = String(form.get('fieldKey') ?? '');

    const result = await attempt(() =>
      api.deleteField(session, org, params.collectionKey, fieldKey),
    );
    if (!result.ok) return fail(result.status, { error: result.message });

    redirect(303, `/data/${params.collectionKey}?org=${org}`);
  },

  deleteCollection: async ({ locals, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = organisationOf(url, session);

    const result = await attempt(() => api.deleteCollection(session, org, params.collectionKey));
    if (!result.ok) return fail(result.status, { error: result.message });

    redirect(303, `/data?org=${org}`);
  },

  deleteFile: async ({ locals, request, url, params }) => {
    const session = requireSession(locals.session, url.pathname);
    const org = organisationOf(url, session);

    const form = await request.formData();
    const fileId = String(form.get('fileId') ?? '');
    const recordId = String(form.get('recordId') ?? '');

    const result = await attempt(() => api.deleteFile(session, org, fileId));
    if (!result.ok) return fail(result.status, { error: result.message });

    redirect(303, `/data/${params.collectionKey}?org=${org}&record=${recordId}`);
  },
};
