/**
 * Who gets told.
 *
 * The hardest question in this stage, and the one most easily got wrong in a direction
 * nobody notices: notify too few and the feature does nothing, notify everybody and the
 * bell becomes noise people learn to ignore — which is the same as notifying nobody,
 * only with more writing.
 *
 * Each answer below names its audience and why that audience and not a wider one.
 */
import type { Queryable } from '@bmscore/records';

/**
 * Everybody who could act on an approval: the workspace's explicit members.
 *
 * Not "everybody in the organisation". An approval belongs to a workspace, and a
 * workspace is an authorisation boundary (§1.11) — telling Operations about a decision
 * waiting in Sales would be leaking the existence of Sales' work to people the whole
 * mechanism exists to keep out of it.
 *
 * Organisation owners and admins are implicitly admin in every workspace and are
 * deliberately **not** added here. They can reach the approval, but a platform that
 * notified every owner of every approval in every department would be unusable in the
 * first organisation that grew past one team.
 */
export async function approvalRecipients(
  db: Queryable,
  workspaceId: number,
): Promise<string[]> {
  const result = await db.query<{ user_id: string }>(
    `SELECT user_id FROM core.workspace_members WHERE workspace_id = $1`,
    [workspaceId],
  );
  return result.rows.map((row) => row.user_id);
}

/**
 * Who hears about a failed automation: the workspace's owners and admins.
 *
 * Narrower than approvals, on purpose. An approval is a request addressed to whoever can
 * decide it; a failure is an operational problem addressed to whoever runs the
 * workspace. Telling every member that a nightly job failed gives most of them nothing
 * they can act on, and the first thing an unactionable notification teaches is to stop
 * reading the bell.
 */
export async function failureRecipients(db: Queryable, workspaceId: number): Promise<string[]> {
  const result = await db.query<{ user_id: string }>(
    `SELECT user_id
       FROM core.workspace_members
      WHERE workspace_id = $1
        AND role IN ('owner', 'admin')`,
    [workspaceId],
  );
  return result.rows.map((row) => row.user_id);
}

/**
 * Who hears that somebody joined: everybody with a workspace membership in the tenant.
 *
 * Organisation-level news, so it has no workspace of its own — but the recipients still
 * have to come from somewhere, and the tenant database only knows about people through
 * `core.workspace_members`. That is a real limitation: a member of the organisation who
 * is in no workspace will not be told, because as far as the tenant database is
 * concerned they do not exist.
 *
 * The alternative is reading the control plane's membership list from here, which would
 * mean this package depending on DynamoDB to write a row into PostgreSQL. The caller
 * has that list already when it is the API, so `distinctMembers` is what it falls back
 * to rather than what it must use.
 */
export async function distinctMembers(db: Queryable): Promise<string[]> {
  const result = await db.query<{ user_id: string }>(
    `SELECT DISTINCT user_id FROM core.workspace_members`,
  );
  return result.rows.map((row) => row.user_id);
}
