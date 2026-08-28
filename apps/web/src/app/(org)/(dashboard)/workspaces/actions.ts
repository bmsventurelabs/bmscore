'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export interface CreateWorkspaceState {
  name?: string;
  error?: string;
}

/**
 * Creates a workspace and enters it.
 *
 * Two failures worth naming rather than swallowing into "something went wrong":
 *
 *  - `plan_limit_exceeded` (403) — the plan caps workspaces (trial/free 1, starter 3,
 *    pro 10, enterprise 50) and the check is a `pg_advisory_xact_lock` at creation, so
 *    this is a real, final answer rather than a race the user should retry.
 *  - `forbidden` (403) — creating a workspace needs org owner or admin. A member seeing
 *    the button at all is a UI bug, but the server is the boundary either way.
 */
export async function createWorkspaceAction(
  _prev: CreateWorkspaceState,
  formData: FormData,
): Promise<CreateWorkspaceState> {
  const name = String(formData.get('name') ?? '').trim();
  const description = String(formData.get('description') ?? '').trim();

  if (!name) return { error: 'A workspace name is required.' };
  if (name.length > 120) return { name, error: 'Name must be 120 characters or fewer.' };

  const { session, selected } = await resolveOrganisation('/workspaces');

  let key: string;
  try {
    const { workspace } = await api.createWorkspace(session, selected.organisation_id, {
      name,
      ...(description ? { description } : {}),
    });
    key = workspace.key;
  } catch (error) {
    if (error instanceof ApiRequestError) {
      return { name, error: error.message };
    }
    return { name, error: 'Could not create the workspace. Please try again.' };
  }

  revalidatePath('/workspaces');
  // Outside the try/catch: redirect() signals by throwing, and a catch around it would
  // report a generic error instead of navigating.
  redirect(`/w/${encodeURIComponent(key)}/data`);
}

export interface RenameWorkspaceState {
  error?: string;
  ok?: boolean;
}

export async function renameWorkspaceAction(
  _prev: RenameWorkspaceState,
  formData: FormData,
): Promise<RenameWorkspaceState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const name = String(formData.get('name') ?? '').trim();
  const description = String(formData.get('description') ?? '').trim();

  if (!workspaceKey) return { error: 'Missing workspace.' };
  if (!name) return { error: 'A workspace name is required.' };

  const { session, selected } = await resolveOrganisation('/workspaces');

  try {
    // The key is deliberately not sent: renaming changes the label, never the identity
    // that every URL and audit row already points at.
    await api.renameWorkspace(session, selected.organisation_id, workspaceKey, {
      name,
      description,
    });
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Could not rename the workspace. Please try again.' };
  }

  revalidatePath('/workspaces');
  return { ok: true };
}
