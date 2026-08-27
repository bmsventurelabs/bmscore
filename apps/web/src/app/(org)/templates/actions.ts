'use server';

import { revalidatePath } from 'next/cache';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export interface InstallTemplateState {
  error?: string;
  installed?: string;
}

/**
 * Installs a template into a chosen workspace.
 *
 * Templates are catalogued organisation-wide but *installed* into one workspace — the
 * collections, agent and workflow they create all carry a `workspace_id`. So the picker
 * on this page is not decoration: the API has no notion of an organisation-wide install.
 *
 * The API answers 202, not 201. Installation runs as a Step Functions execution on AWS
 * (inline in local dev), so a success here means "accepted", not "finished" — the UI
 * must not claim the tables exist yet.
 */
export async function installTemplateAction(
  _prev: InstallTemplateState,
  formData: FormData,
): Promise<InstallTemplateState> {
  const templateKey = String(formData.get('template_key') ?? '');
  const workspaceKey = String(formData.get('workspace_key') ?? '');

  if (!templateKey) return { error: 'Missing template.' };
  if (!workspaceKey) return { error: 'Choose a workspace to install into.' };

  const { session, selected } = await resolveOrganisation('/templates');

  try {
    await api.installTemplate(session, selected.organisation_id, workspaceKey, templateKey);
  } catch (error) {
    if (error instanceof ApiRequestError) {
      // 409 means it is already installed in that workspace. Installing is
      // check-then-create throughout, so this is a statement of fact, not a failure.
      return { error: error.message };
    }
    return { error: 'Could not start the install. Please try again.' };
  }

  revalidatePath('/templates');
  return { installed: workspaceKey };
}
