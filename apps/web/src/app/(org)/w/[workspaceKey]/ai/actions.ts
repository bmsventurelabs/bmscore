'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  ApiRequestError,
  api,
  type ChannelPublishPreview,
  type CreateChannelPayload,
  type PermissionGrantPayload,
} from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

function aiPath(workspaceKey: string, agentKey?: string): string {
  const base = `/w/${encodeURIComponent(workspaceKey)}/ai`;
  return agentKey ? `${base}/${encodeURIComponent(agentKey)}` : base;
}

export interface AgentState {
  error?: string;
  ok?: boolean;
  /** Carries a hint the raw error cannot, e.g. "grant a table first". */
  hint?: string;
}

function describe(error: unknown, fallback: string): AgentState {
  if (error instanceof ApiRequestError) return { error: error.message };
  return { error: fallback };
}

export async function createAgentAction(
  _prev: AgentState,
  formData: FormData,
): Promise<AgentState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const name = String(formData.get('name') ?? '').trim();
  const description = String(formData.get('description') ?? '').trim();

  if (!workspaceKey) return { error: 'Missing workspace.' };
  if (!name) return { error: 'A name is required.' };

  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey));

  let key: string;
  try {
    const { agent } = await api.createAgent(session, selected.organisation_id, workspaceKey, {
      name,
      ...(description ? { description } : {}),
    });
    key = agent.key;
  } catch (error) {
    return describe(error, 'Could not create the agent.');
  }

  revalidatePath(aiPath(workspaceKey), 'layout');
  redirect(aiPath(workspaceKey, key));
}

/**
 * Saves the agent's configuration.
 *
 * Every edit writes the **draft**. A published version is never mutated, so what is
 * running keeps running until somebody publishes — which is a separate act, and the
 * reason the form has two buttons rather than one.
 */
export async function updateAgentAction(
  workspaceKey: string,
  agentKey: string,
  input: {
    name?: string;
    description?: string | null;
    instructions?: string;
    model?: string;
    config?: Record<string, unknown>;
  },
): Promise<AgentState> {
  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey, agentKey));

  try {
    await api.updateAgent(session, selected.organisation_id, workspaceKey, agentKey, input);
  } catch (error) {
    return describe(error, 'Could not save the agent.');
  }

  revalidatePath(aiPath(workspaceKey), 'layout');
  return { ok: true };
}

/**
 * Publishes the draft.
 *
 * The API refuses an agent with no readable collection, and it is right to: an agent
 * that can reach nothing has no tools, so publishing it produces something that can
 * only apologise. That refusal is worth translating — the fix is on the Access tab, and
 * the raw message does not say so.
 */
export async function publishAgentAction(
  workspaceKey: string,
  agentKey: string,
): Promise<AgentState> {
  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey, agentKey));

  try {
    await api.publishAgent(session, selected.organisation_id, workspaceKey, agentKey);
  } catch (error) {
    if (error instanceof ApiRequestError && /read|permission|grant/i.test(error.message)) {
      return {
        error: error.message,
        hint: 'Give the agent read access to at least one table on the Access tab, then publish.',
      };
    }
    return describe(error, 'Could not publish the agent.');
  }

  revalidatePath(aiPath(workspaceKey), 'layout');
  return { ok: true };
}

export async function archiveAgentAction(
  workspaceKey: string,
  agentKey: string,
): Promise<AgentState> {
  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey, agentKey));

  try {
    await api.archiveAgent(session, selected.organisation_id, workspaceKey, agentKey);
  } catch (error) {
    return describe(error, 'Could not archive the agent.');
  }

  revalidatePath(aiPath(workspaceKey), 'layout');
  return { ok: true };
}

/**
 * Replaces the agent's collection grants wholesale.
 *
 * The API takes the whole set and revokes anything absent, so the panel always sends
 * every row rather than a delta — a partial payload would silently drop grants the user
 * never touched.
 *
 * Note these are a ceiling, not a guarantee: at run time each grant is intersected with
 * what the workspace can actually reach, so a grant on a table shared in read-only
 * cannot become a write.
 */
export async function setPermissionsAction(
  workspaceKey: string,
  agentKey: string,
  grants: PermissionGrantPayload[],
): Promise<AgentState> {
  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey, agentKey));

  try {
    await api.setAgentPermissions(
      session,
      selected.organisation_id,
      workspaceKey,
      agentKey,
      grants,
    );
  } catch (error) {
    return describe(error, 'Could not save access.');
  }

  revalidatePath(aiPath(workspaceKey), 'layout');
  return { ok: true };
}

export interface ThreadState extends AgentState {
  threadId?: string;
}

export async function createThreadAction(
  workspaceKey: string,
  agentKey: string,
): Promise<ThreadState> {
  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey, agentKey));

  try {
    const { thread } = await api.createThread(
      session,
      selected.organisation_id,
      workspaceKey,
      agentKey,
    );
    revalidatePath(aiPath(workspaceKey, agentKey));
    return { ok: true, threadId: thread.threadId };
  } catch (error) {
    return describe(error, 'Could not start a conversation.');
  }
}

// ---------------------------------------------------------------------------
// Channels (§2.29)
// ---------------------------------------------------------------------------

/**
 * Creates a channel. It is **not** live yet: publishing is a second, deliberate step.
 *
 * That split is the whole point. Making a channel live means anyone who can reach the
 * address can use everything the agent behind it can reach, and the person doing it should
 * have to look at that list first.
 */
export async function createChannelAction(
  workspaceKey: string,
  input: CreateChannelPayload,
): Promise<AgentState> {
  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey));

  try {
    await api.createChannel(session, selected.organisation_id, workspaceKey, input);
  } catch (error) {
    return describe(error, 'Could not create the channel.');
  }

  revalidatePath(aiPath(workspaceKey), 'layout');
  return { ok: true };
}

/**
 * Fetches what an admin must review before publishing.
 *
 * A server action rather than data loaded with the page, and the timing is the point: the
 * fingerprint has to describe the grants as they are *now*, at the moment of asking. A
 * value captured when the page rendered could be minutes stale, which is exactly the gap
 * the gate exists to close.
 */
export async function channelPublishPreviewAction(
  workspaceKey: string,
  channelKey: string,
): Promise<{ preview?: ChannelPublishPreview; error?: string }> {
  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey));

  try {
    return {
      preview: await api.channelPublishPreview(
        session,
        selected.organisation_id,
        workspaceKey,
        channelKey,
      ),
    };
  } catch (error) {
    return describe(error, 'Could not read this agent\u2019s permissions.');
  }
}

/**
 * Makes a channel live, carrying the fingerprint of the grants that were shown.
 *
 * The API refuses a fingerprint that no longer matches the agent's current grants, so
 * widening an agent between reading the preview and confirming it fails rather than
 * silently going live with more reach than was reviewed.
 */
export async function publishChannelAction(
  workspaceKey: string,
  channelKey: string,
  grantsFingerprint: string,
): Promise<AgentState> {
  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey));

  try {
    await api.publishChannel(
      session,
      selected.organisation_id,
      workspaceKey,
      channelKey,
      grantsFingerprint,
    );
  } catch (error) {
    return describe(error, 'Could not publish the channel.');
  }

  revalidatePath(aiPath(workspaceKey), 'layout');
  return { ok: true };
}

export async function deleteChannelAction(
  workspaceKey: string,
  channelKey: string,
): Promise<AgentState> {
  const { session, selected } = await resolveOrganisation(aiPath(workspaceKey));

  try {
    await api.deleteChannel(session, selected.organisation_id, workspaceKey, channelKey);
  } catch (error) {
    return describe(error, 'Could not remove the channel.');
  }

  revalidatePath(aiPath(workspaceKey), 'layout');
  return { ok: true };
}
