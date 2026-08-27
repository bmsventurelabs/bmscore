'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  ApiRequestError,
  api,
  type FieldType,
  type NewFieldInput,
  type RecordWriteValue,
} from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

function dataPath(workspaceKey: string, collectionKey?: string): string {
  const base = `/w/${encodeURIComponent(workspaceKey)}/data`;
  return collectionKey ? `${base}/${encodeURIComponent(collectionKey)}` : base;
}

/** Every action here answers the same way, so the forms can all read one shape. */
export interface MutationState {
  error?: string;
  ok?: boolean;
  /** Set when the action wants the caller to know what it produced. */
  createdKey?: string;
}

function describe(error: unknown, fallback: string): MutationState {
  if (error instanceof ApiRequestError) return { error: error.message };
  return { error: fallback };
}

// --- tables ----------------------------------------------------------------

export async function createCollectionAction(
  _prev: MutationState,
  formData: FormData,
): Promise<MutationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const name = String(formData.get('name') ?? '').trim();

  if (!workspaceKey) return { error: 'Missing workspace.' };
  if (!name) return { error: 'A table name is required.' };

  const { session, selected } = await resolveOrganisation(dataPath(workspaceKey));

  let key: string;
  try {
    // No fields: a new table starts with only its system columns, and the header's
    // "+" is how the first real field gets added. Guessing a "Name" field would be a
    // decision the user never made and would then have to undo.
    const { collection } = await api.createCollection(
      session,
      selected.organisation_id,
      workspaceKey,
      { name, fields: [] },
    );
    key = collection.key;
  } catch (error) {
    return describe(error, 'Could not create the table. Please try again.');
  }

  revalidatePath(dataPath(workspaceKey), 'layout');
  redirect(dataPath(workspaceKey, key));
}

export async function renameCollectionAction(
  _prev: MutationState,
  formData: FormData,
): Promise<MutationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  const name = String(formData.get('name') ?? '').trim();

  if (!workspaceKey || !collectionKey) return { error: 'Missing table.' };
  if (!name) return { error: 'A table name is required.' };

  const { session, selected } = await resolveOrganisation(dataPath(workspaceKey, collectionKey));

  try {
    // Only the display name moves. The key, its physical table and every column name
    // are immutable for the life of the collection.
    await api.renameCollection(
      session,
      selected.organisation_id,
      workspaceKey,
      collectionKey,
      name,
    );
  } catch (error) {
    return describe(error, 'Could not rename the table.');
  }

  revalidatePath(dataPath(workspaceKey), 'layout');
  return { ok: true };
}

export async function deleteCollectionAction(
  _prev: MutationState,
  formData: FormData,
): Promise<MutationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  if (!workspaceKey || !collectionKey) return { error: 'Missing table.' };

  const { session, selected } = await resolveOrganisation(dataPath(workspaceKey));

  try {
    await api.deleteCollection(session, selected.organisation_id, workspaceKey, collectionKey);
  } catch (error) {
    // 409 means another table's link field still points here. The API names the
    // referencing collections, so pass its message through rather than flattening it.
    return describe(error, 'Could not delete the table.');
  }

  revalidatePath(dataPath(workspaceKey), 'layout');
  redirect(dataPath(workspaceKey));
}

// --- fields ----------------------------------------------------------------

export async function addFieldAction(
  _prev: MutationState,
  formData: FormData,
): Promise<MutationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  const name = String(formData.get('name') ?? '').trim();
  const type = String(formData.get('type') ?? '') as FieldType;

  if (!workspaceKey || !collectionKey) return { error: 'Missing table.' };
  if (!name) return { error: 'A field name is required.' };
  if (!type) return { error: 'Choose a field type.' };

  const input: NewFieldInput = {
    name,
    type,
    required: formData.get('required') === 'on',
    unique: formData.get('unique') === 'on',
  };

  if (type === 'single_select') {
    const choices = String(formData.get('choices') ?? '')
      .split('\n')
      .map((choice) => choice.trim())
      .filter(Boolean);
    if (choices.length === 0) return { error: 'A single select needs at least one choice.' };
    input.options = { choices };
  }

  if (type === 'relationship') {
    const related = String(formData.get('related_collection') ?? '');
    if (!related) return { error: 'Choose the table to link to.' };
    input.relatedCollection = related;
  }

  const { session, selected } = await resolveOrganisation(dataPath(workspaceKey, collectionKey));

  try {
    await api.addField(session, selected.organisation_id, workspaceKey, collectionKey, input);
  } catch (error) {
    return describe(error, 'Could not add the field.');
  }

  revalidatePath(dataPath(workspaceKey), 'layout');
  return { ok: true };
}

export async function renameFieldAction(
  _prev: MutationState,
  formData: FormData,
): Promise<MutationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  const fieldKey = String(formData.get('field_key') ?? '');
  const name = String(formData.get('name') ?? '').trim();

  if (!workspaceKey || !collectionKey || !fieldKey) return { error: 'Missing field.' };
  if (!name) return { error: 'A field name is required.' };

  const { session, selected } = await resolveOrganisation(dataPath(workspaceKey, collectionKey));

  try {
    await api.renameField(
      session,
      selected.organisation_id,
      workspaceKey,
      collectionKey,
      fieldKey,
      name,
    );
  } catch (error) {
    return describe(error, 'Could not rename the field.');
  }

  revalidatePath(dataPath(workspaceKey), 'layout');
  return { ok: true };
}

export async function deleteFieldAction(
  _prev: MutationState,
  formData: FormData,
): Promise<MutationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  const fieldKey = String(formData.get('field_key') ?? '');
  if (!workspaceKey || !collectionKey || !fieldKey) return { error: 'Missing field.' };

  const { session, selected } = await resolveOrganisation(dataPath(workspaceKey, collectionKey));

  try {
    await api.deleteField(session, selected.organisation_id, workspaceKey, collectionKey, fieldKey);
  } catch (error) {
    return describe(error, 'Could not delete the field.');
  }

  revalidatePath(dataPath(workspaceKey), 'layout');
  return { ok: true };
}

// --- records ---------------------------------------------------------------

/**
 * Values arrive already typed from the drawer, which knows each field's type; this only
 * has to hand them on. It sends *only the keys the form submitted* — the API rejects an
 * unknown key rather than ignoring it, and a `file` key is refused outright.
 */
function readValues(formData: FormData): Record<string, RecordWriteValue> {
  const raw = formData.get('values');
  if (typeof raw !== 'string' || !raw) return {};
  try {
    return JSON.parse(raw) as Record<string, RecordWriteValue>;
  } catch {
    return {};
  }
}

export async function createRecordAction(
  _prev: MutationState,
  formData: FormData,
): Promise<MutationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  if (!workspaceKey || !collectionKey) return { error: 'Missing table.' };

  const { session, selected } = await resolveOrganisation(dataPath(workspaceKey, collectionKey));

  try {
    const { record } = await api.createRecord(
      session,
      selected.organisation_id,
      workspaceKey,
      collectionKey,
      readValues(formData),
    );
    revalidatePath(dataPath(workspaceKey, collectionKey));
    return { ok: true, createdKey: record.id };
  } catch (error) {
    return describe(error, 'Could not create the record.');
  }
}

export async function updateRecordAction(
  _prev: MutationState,
  formData: FormData,
): Promise<MutationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  const recordId = String(formData.get('record_id') ?? '');
  if (!workspaceKey || !collectionKey || !recordId) return { error: 'Missing record.' };

  const values = readValues(formData);
  if (Object.keys(values).length === 0) return { ok: true };

  const { session, selected } = await resolveOrganisation(dataPath(workspaceKey, collectionKey));

  try {
    await api.updateRecord(
      session,
      selected.organisation_id,
      workspaceKey,
      collectionKey,
      recordId,
      values,
    );
  } catch (error) {
    return describe(error, 'Could not save the record.');
  }

  revalidatePath(dataPath(workspaceKey, collectionKey));
  return { ok: true };
}

export interface DeleteRecordsState {
  error?: string;
  deleted?: number;
}

/**
 * Deletes the selected records, one call each.
 *
 * There is no bulk delete in the backend — `RecordEngine` is single-record throughout,
 * and each delete writes its own audit row and outbox event inside its own transaction.
 * Looping here keeps that true. It also means the operation is *not* atomic, so a
 * partial failure is reported as a partial failure rather than as "something went
 * wrong": the rows that went are gone, and the user needs to know which count they got.
 */
export async function deleteRecordsAction(
  _prev: DeleteRecordsState,
  formData: FormData,
): Promise<DeleteRecordsState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  const ids = formData.getAll('record_id').map(String).filter(Boolean);

  if (!workspaceKey || !collectionKey) return { error: 'Missing table.' };
  if (ids.length === 0) return { error: 'Nothing selected.' };

  const { session, selected } = await resolveOrganisation(dataPath(workspaceKey, collectionKey));

  let deleted = 0;
  let failure: string | undefined;

  for (const id of ids) {
    try {
      await api.deleteRecord(session, selected.organisation_id, workspaceKey, collectionKey, id);
      deleted += 1;
    } catch (error) {
      failure = error instanceof ApiRequestError ? error.message : 'a record could not be deleted';
      break;
    }
  }

  revalidatePath(dataPath(workspaceKey, collectionKey));

  if (failure) {
    return {
      deleted,
      error:
        deleted === 0
          ? `Nothing was deleted: ${failure}`
          : `Deleted ${deleted} of ${ids.length}, then stopped: ${failure}`,
    };
  }

  return { deleted };
}
