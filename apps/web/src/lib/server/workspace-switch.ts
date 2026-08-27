'use server';

import { redirect } from 'next/navigation';
import { setCurrentWorkspace } from './session';

/**
 * Remembers the workspace the user picked, then enters it.
 *
 * A Server Action because a Server Component cannot write cookies — the same constraint
 * that makes `setCurrentOrganisation` an explicit act rather than a side effect of
 * rendering a layout.
 *
 * It stores the key without checking it, deliberately: the cookie carries no authority.
 * The workspace layout resolves the key in the URL against `core.workspace_members` on
 * every request, so an unknown or unreachable key renders a 404 rather than anything
 * belonging to another department.
 *
 * Since the restructure the cookie is only a "last visited" hint — the URL is where the
 * workspace actually lives, which is what makes a workspace linkable and the browser
 * back button correct.
 */
export async function switchWorkspaceAction(formData: FormData): Promise<void> {
  const key = formData.get('workspace_key');
  if (typeof key !== 'string' || key.length === 0) redirect('/workspaces');

  await setCurrentWorkspace(key);
  redirect(`/w/${encodeURIComponent(key)}/data`);
}
