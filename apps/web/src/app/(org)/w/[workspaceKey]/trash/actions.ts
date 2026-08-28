'use server';

import { revalidatePath } from 'next/cache';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export interface RestoreState {
  error?: string;
  ok?: boolean;
  message?: string;
}

/**
 * Putting things back.
 *
 * Every one of these can fail for a reason the person needs to read, which is why the
 * API's message is surfaced verbatim rather than flattened into "could not restore":
 *
 *   - a unique value the record was holding has been taken by a row created since;
 *   - a collection or field key has been reused while the original was in the trash;
 *   - the retention window passed and the sweep already purged it.
 *
 * The first two are states the partial unique indexes deliberately permit — reusing a
 * trashed key is a feature — so they are ordinary outcomes rather than faults, and the
 * only useful response is to say which collision happened.
 */
async function restore(
  workspaceKey: string,
  operation: (context: {
    session: Awaited<ReturnType<typeof resolveOrganisation>>['session'];
    organisationId: string;
  }) => Promise<RestoreState>,
): Promise<RestoreState> {
  const { session, selected } = await resolveOrganisation(`/w/${workspaceKey}/trash`);

  try {
    const result = await operation({ session, organisationId: selected.organisation_id });
    revalidatePath(`/w/${workspaceKey}/trash`);
    // The restored thing reappears in the data section, which is a different segment.
    revalidatePath(`/w/${workspaceKey}/data`, 'layout');
    return result;
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Could not restore that. Please try again.' };
  }
}

export async function restoreRecordAction(
  _prev: RestoreState,
  formData: FormData,
): Promise<RestoreState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  const recordId = String(formData.get('record_id') ?? '');
  if (!workspaceKey || !collectionKey || !recordId) return { error: 'Missing record.' };

  return restore(workspaceKey, async ({ session, organisationId }) => {
    await api.restoreRecord(session, organisationId, workspaceKey, collectionKey, recordId);
    return { ok: true, message: 'Record restored.' };
  });
}

export async function restoreCollectionAction(
  _prev: RestoreState,
  formData: FormData,
): Promise<RestoreState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  if (!workspaceKey || !collectionKey) return { error: 'Missing table.' };

  return restore(workspaceKey, async ({ session, organisationId }) => {
    await api.restoreCollection(session, organisationId, workspaceKey, collectionKey);
    return { ok: true, message: 'Table restored, with the fields that went with it.' };
  });
}

export async function restoreFieldAction(
  _prev: RestoreState,
  formData: FormData,
): Promise<RestoreState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const collectionKey = String(formData.get('collection_key') ?? '');
  const fieldKey = String(formData.get('field_key') ?? '');
  if (!workspaceKey || !collectionKey || !fieldKey) return { error: 'Missing field.' };

  return restore(workspaceKey, async ({ session, organisationId }) => {
    await api.restoreField(session, organisationId, workspaceKey, collectionKey, fieldKey);
    return { ok: true, message: 'Field restored, with its data.' };
  });
}
