import 'server-only';
import { cache } from 'react';
import { api, type AgentSummaryView, type CollectionView, type WorkflowSummaryView } from './api';
import type { Session } from './session';

/**
 * The workspace's tables, resolved once per request.
 *
 * Deduped for the same reason `listOrganisations` is: the Data layout renders the table
 * list and the page inside it needs the same array — for the add-field dialog's
 * relationship targets, and to find the collection the URL names. Without this they
 * would each ask the API for the same answer, and Next.js has no equivalent of
 * SvelteKit's `parent()` to hand one down to the other.
 *
 * The list is what the *caller's workspace can reach*, which includes collections shared
 * into it from elsewhere. Nothing here can tell those apart — see `decisions.md` §5 — so
 * no consumer should imply that it can.
 */
export const resolveCollections = cache(
  async (
    session: Session,
    organisationId: string,
    workspaceKey: string,
  ): Promise<CollectionView[]> => {
    const { collections } = await api.listCollections(session, organisationId, workspaceKey);
    return collections;
  },
);

/**
 * The workspace's automations, resolved once per request.
 *
 * Same reason as `resolveCollections`: the Automations layout renders the list and the
 * page inside it needs the same array — a `workflow.start` step picks its target from it.
 */
export const resolveWorkflows = cache(
  async (
    session: Session,
    organisationId: string,
    workspaceKey: string,
  ): Promise<WorkflowSummaryView[]> => {
    const { workflows } = await api.listWorkflows(session, organisationId, workspaceKey);
    return workflows;
  },
);

/**
 * The workspace's agents, resolved once per request.
 *
 * Same reason as the two above: the AI layout renders the list and the page inside it
 * needs the same array.
 */
export const resolveAgents = cache(
  async (
    session: Session,
    organisationId: string,
    workspaceKey: string,
  ): Promise<AgentSummaryView[]> => {
    const { agents } = await api.listAgents(session, organisationId, workspaceKey);
    return agents;
  },
);
