/**
 * Reads a workspace-scoped endpoint across every workspace the caller can reach.
 *
 * Activity and Approvals sit in the *organisation* sidebar, but the API has no
 * organisation-wide run list or approval queue — both are workspace-scoped, because a
 * workspace is the authorisation boundary and an organisation-wide query would have to
 * ignore it. So the aggregation happens here, on the server, over exactly the
 * workspaces `listWorkspaces` returned. Nothing is queried that the caller could not
 * have queried one page at a time.
 *
 * The fan-out is bounded by the plan's workspace cap — 1 on trial and free, 3 on
 * starter, 10 on pro, 50 on enterprise — so this is a handful of parallel requests
 * against an already-warm connection, not an unbounded loop.
 *
 * One workspace failing does not fail the page. A run list is a read; if a single
 * workspace errors the honest thing is to show the rest and name the one that did not
 * load, rather than replace everything with a stack trace.
 */
import 'server-only';
import type { WorkspaceSummary } from './api';

export interface FanOutRow<T> {
  workspace: WorkspaceSummary;
  items: T[];
}

export interface FanOutResult<T> {
  rows: FanOutRow<T>[];
  /** Workspaces whose read failed, by name — surfaced rather than swallowed. */
  failed: string[];
}

export async function fanOutWorkspaces<T>(
  workspaces: WorkspaceSummary[],
  read: (workspaceKey: string) => Promise<T[]>,
): Promise<FanOutResult<T>> {
  const settled = await Promise.allSettled(
    workspaces.map(async (workspace) => ({
      workspace,
      items: await read(workspace.key),
    })),
  );

  const rows: FanOutRow<T>[] = [];
  const failed: string[] = [];

  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      rows.push(result.value);
    } else {
      failed.push(workspaces[index]!.name);
    }
  });

  return { rows, failed };
}

/** Flattens a fan-out into one list, tagging each item with the workspace it came from. */
export function flatten<T>(result: FanOutResult<T>): (T & { _workspace: WorkspaceSummary })[] {
  return result.rows.flatMap((row) =>
    row.items.map((item) => ({ ...item, _workspace: row.workspace })),
  );
}
