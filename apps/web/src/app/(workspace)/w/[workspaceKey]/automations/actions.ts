'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import type { WorkflowDefinition } from '@/lib/workflow';

function automationsPath(workspaceKey: string, workflowKey?: string): string {
  const base = `/w/${encodeURIComponent(workspaceKey)}/automations`;
  return workflowKey ? `${base}/${encodeURIComponent(workflowKey)}` : base;
}

export interface AutomationState {
  error?: string;
  ok?: boolean;
  /** Set by save, so the builder knows which version to offer for publishing. */
  version?: number;
}

function describe(error: unknown, fallback: string): AutomationState {
  if (error instanceof ApiRequestError) return { error: error.message };
  return { error: fallback };
}

/** Matches `/^[a-z][a-z0-9_]*$/` on the API, generated so nobody has to type one. */
function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return /^[a-z]/.test(slug) ? slug : `automation_${slug}`.slice(0, 60);
}

export async function createAutomationAction(
  _prev: AutomationState,
  formData: FormData,
): Promise<AutomationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const name = String(formData.get('name') ?? '').trim();
  const description = String(formData.get('description') ?? '').trim();

  if (!workspaceKey) return { error: 'Missing workspace.' };
  if (!name) return { error: 'A name is required.' };

  const { session, selected } = await resolveOrganisation(automationsPath(workspaceKey));

  let key: string;
  try {
    const { workflow } = await api.createWorkflow(session, selected.organisation_id, workspaceKey, {
      key: slugify(name),
      name,
      ...(description ? { description } : {}),
    });
    key = workflow.key;
  } catch (error) {
    return describe(error, 'Could not create the automation.');
  }

  revalidatePath(automationsPath(workspaceKey), 'layout');
  redirect(automationsPath(workspaceKey, key));
}

/**
 * Saves the definition as a **new version**.
 *
 * Every save writes a version rather than overwriting one; publishing is a separate act
 * that names the version to run. That is the backend's model, not a UI choice, and the
 * builder shows both buttons because collapsing them would mean every keystroke-adjacent
 * save silently changed what is running in production.
 */
export async function saveDefinitionAction(
  workspaceKey: string,
  workflowKey: string,
  definition: WorkflowDefinition,
): Promise<AutomationState> {
  const { session, selected } = await resolveOrganisation(
    automationsPath(workspaceKey, workflowKey),
  );

  try {
    const { version } = await api.saveWorkflowDraft(
      session,
      selected.organisation_id,
      workspaceKey,
      workflowKey,
      definition,
    );
    revalidatePath(automationsPath(workspaceKey, workflowKey));
    return { ok: true, version: version.version };
  } catch (error) {
    return describe(error, 'Could not save the automation.');
  }
}

/**
 * Publishes a version.
 *
 * The API re-checks every `collection`, `agent_key` and `workflow_key` the definition
 * names and reports all of the failures in one message, so its text is passed through
 * rather than flattened — "unknown agent triage, unknown collection parts" is the useful
 * answer, and a generic failure would throw it away.
 */
export async function publishDefinitionAction(
  workspaceKey: string,
  workflowKey: string,
  version: number,
): Promise<AutomationState> {
  const { session, selected } = await resolveOrganisation(
    automationsPath(workspaceKey, workflowKey),
  );

  try {
    await api.publishWorkflow(
      session,
      selected.organisation_id,
      workspaceKey,
      workflowKey,
      version,
    );
  } catch (error) {
    return describe(error, 'Could not publish the automation.');
  }

  revalidatePath(automationsPath(workspaceKey, workflowKey));
  return { ok: true };
}

export async function createTriggerAction(
  _prev: AutomationState,
  formData: FormData,
): Promise<AutomationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const workflowKey = String(formData.get('workflow_key') ?? '');
  const triggerType = String(formData.get('trigger_type') ?? '');

  if (!workspaceKey || !workflowKey) return { error: 'Missing automation.' };
  if (!triggerType) return { error: 'Choose a trigger type.' };

  const config: Record<string, unknown> = {};

  // The API enforces these two pairings itself; checking here means the author is told
  // which box to fill rather than handed a validation error about a field name.
  if (triggerType === 'record.created' || triggerType === 'record.updated') {
    const collection = String(formData.get('collection') ?? '');
    if (!collection) return { error: 'Choose the table this trigger watches.' };
    config.collection = collection;

    const fields = formData.getAll('fields').map(String).filter(Boolean);
    if (fields.length > 0) config.fields = fields;
  }

  if (triggerType === 'schedule') {
    const expression = String(formData.get('schedule_expression') ?? '').trim();
    if (!expression) return { error: 'A schedule expression is required.' };
    config.schedule_expression = expression;

    const timezone = String(formData.get('timezone') ?? '').trim();
    if (timezone) config.timezone = timezone;
  }

  const { session, selected } = await resolveOrganisation(
    automationsPath(workspaceKey, workflowKey),
  );

  try {
    await api.createWorkflowTrigger(session, selected.organisation_id, workspaceKey, workflowKey, {
      trigger_type: triggerType,
      config,
      is_enabled: true,
    });
  } catch (error) {
    return describe(error, 'Could not add the trigger.');
  }

  revalidatePath(automationsPath(workspaceKey, workflowKey));
  return { ok: true };
}

export async function deleteTriggerAction(
  _prev: AutomationState,
  formData: FormData,
): Promise<AutomationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const workflowKey = String(formData.get('workflow_key') ?? '');
  const triggerId = Number(formData.get('trigger_id'));

  if (!workspaceKey || !workflowKey || !Number.isInteger(triggerId)) {
    return { error: 'Missing trigger.' };
  }

  const { session, selected } = await resolveOrganisation(
    automationsPath(workspaceKey, workflowKey),
  );

  try {
    // The API removes the EventBridge schedule before the row, so a deleted schedule
    // trigger cannot leave something still firing at a workflow that forgot about it.
    await api.deleteWorkflowTrigger(
      session,
      selected.organisation_id,
      workspaceKey,
      workflowKey,
      triggerId,
    );
  } catch (error) {
    return describe(error, 'Could not remove the trigger.');
  }

  revalidatePath(automationsPath(workspaceKey, workflowKey));
  return { ok: true };
}

/**
 * Runs the published version once.
 *
 * Answers 202: the run is queued with a run id, not finished. The UI says "started" and
 * points at the run rather than implying a result.
 */
export async function runAutomationAction(
  _prev: AutomationState,
  formData: FormData,
): Promise<AutomationState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const workflowKey = String(formData.get('workflow_key') ?? '');
  if (!workspaceKey || !workflowKey) return { error: 'Missing automation.' };

  const { session, selected } = await resolveOrganisation(
    automationsPath(workspaceKey, workflowKey),
  );

  try {
    await api.runWorkflow(session, selected.organisation_id, workspaceKey, workflowKey);
  } catch (error) {
    return describe(error, 'Could not start the automation.');
  }

  revalidatePath(automationsPath(workspaceKey, workflowKey));
  return { ok: true };
}
