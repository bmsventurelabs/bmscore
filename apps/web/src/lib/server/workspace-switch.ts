'use server';

import { redirect } from 'next/navigation';
import { setCurrentWorkspace } from './session';

/**
 * Remembers the workspace the user picked.
 *
 * A Server Action because a Server Component cannot write cookies — the same constraint
 * that makes `setCurrentOrganisation` an explicit act rather than a side effect of
 * rendering a layout.
 *
 * It stores the key without checking it, deliberately: the cookie carries no authority.
 * The next request resolves it against the list the API returns, and an unknown or
 * unreachable key simply falls back to the default workspace.
 */
export async function switchWorkspaceAction(formData: FormData): Promise<void> {
  const key = formData.get('workspace_key');
  if (typeof key === 'string' && key.length > 0) {
    await setCurrentWorkspace(key);
  }
  redirect('/dashboard');
}
