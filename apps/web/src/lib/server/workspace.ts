/**
 * Resolves which workspace the current request is for.
 *
 * The same discipline as `resolveOrganisation`, and for the same reason: the requested
 * workspace — whether it arrived in the path or from the `bmscore_ws` cookie — is a
 * convenience for choosing what to display, never evidence of access. The API resolves
 * the workspace from the URL against `core.workspace_members` on every call, so a forged
 * cookie yields a 404 rather than another department's data.
 *
 * That is why `selected` is only ever picked *out of* the list the API just returned,
 * never taken from the caller directly. `listWorkspaces` returns only the workspaces this
 * user may enter, so anything in that list is a workspace the next request will be
 * allowed into — and anything outside it would have been refused anyway.
 *
 * A tenant always has at least one workspace: migration 0006 seeds `general` into every
 * tenant database, so unlike `resolveOrganisation` there is no empty case to redirect on.
 * An empty list here means the *user* is in none of them, which is a different problem
 * and gets a different answer.
 */
import 'server-only';
import { cache } from 'react';
import { api, type WorkspaceSummary } from './api';
import { resolveOrganisation, type ResolvedOrganisation } from './organisation';

export interface ResolvedWorkspace extends ResolvedOrganisation {
  workspaces: WorkspaceSummary[];
  selected_workspace: WorkspaceSummary;
}

/**
 * Deduped per request, like `listOrganisations`.
 *
 * The shell renders the switcher and the page inside it needs the same list; without
 * this they would each ask the API for the same answer.
 */
const listWorkspaces = cache(
  async (session: Parameters<typeof api.listWorkspaces>[0], org: string) => {
    const { workspaces } = await api.listWorkspaces(session, org);
    return workspaces;
  },
);

/** Raised when the user is in the organisation but in none of its workspaces. */
export class NoWorkspaceError extends Error {
  constructor(readonly organisationId: string) {
    super('You are not a member of any workspace in this organisation.');
    this.name = 'NoWorkspaceError';
  }
}

export async function resolveWorkspace(
  redirectTo: string,
  requestedOrganisationId?: string,
  requestedWorkspaceKey?: string,
): Promise<ResolvedWorkspace> {
  const organisation = await resolveOrganisation(redirectTo, requestedOrganisationId);
  const { session, selected } = organisation;

  const workspaces = await listWorkspaces(session, selected.organisation_id);

  // Not a redirect: an organisation owner always sees every workspace, so reaching here
  // means an ordinary member whom nobody has added to one yet. That is an administrative
  // gap with a person on the other end of it, not a routing problem — the caller decides
  // how to say so.
  if (workspaces.length === 0) throw new NoWorkspaceError(selected.organisation_id);

  const requested = requestedWorkspaceKey ?? session.workspaceKey;
  const selectedWorkspace =
    workspaces.find((workspace) => workspace.key === requested) ??
    workspaces.find((workspace) => workspace.is_default) ??
    workspaces[0]!;

  return { ...organisation, workspaces, selected_workspace: selectedWorkspace };
}
