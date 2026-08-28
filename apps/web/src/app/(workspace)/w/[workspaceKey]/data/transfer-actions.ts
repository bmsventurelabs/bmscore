'use server';

import { revalidatePath } from 'next/cache';
import { ApiRequestError, api, type ImportPreviewView } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

/**
 * The two halves of an import.
 *
 * Server Actions rather than fetches from the browser, for the reason every call in this
 * app is one: the access token is in an httpOnly cookie and must not reach client
 * JavaScript. The CSV text travels the other way — browser to server — which is fine,
 * because the browser already has it.
 */
export async function previewImportAction(
  workspaceKey: string,
  collectionKey: string,
  csv: string,
): Promise<{ preview: ImportPreviewView } | { error: string }> {
  const { session, selected } = await resolveOrganisation(`/w/${workspaceKey}/data`);

  try {
    const preview = await api.previewImport(
      session,
      selected.organisation_id,
      workspaceKey,
      collectionKey,
      csv,
    );
    return { preview };
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Could not read that file.' };
  }
}

export async function runImportAction(
  workspaceKey: string,
  collectionKey: string,
  csv: string,
): Promise<
  { created: number; failed: number } | { error: string }
> {
  const { session, selected } = await resolveOrganisation(`/w/${workspaceKey}/data`);

  try {
    const result = await api.runImport(
      session,
      selected.organisation_id,
      workspaceKey,
      collectionKey,
      csv,
    );
    // The table is a different route segment, and the rows it renders have just changed.
    revalidatePath(`/w/${workspaceKey}/data`, 'layout');
    return { created: result.created, failed: result.failed };
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Could not import that file.' };
  }
}
