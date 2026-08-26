/**
 * Workspace membership.
 *
 * The second gate, and only ever the second. Organisation membership lives in DynamoDB
 * and is resolved first; this table decides which *part* of an already-authorised
 * tenant the caller reaches. Nothing here is consulted before that has succeeded, which
 * is why removing someone from the organisation can safely leave rows behind — they are
 * denied a step earlier and these rows are never read.
 *
 * `user_id` is the Cognito `sub`, so there is no foreign key to enforce and no user
 * table to join. That is a property of the architecture rather than an omission:
 * identities live in Cognito and DynamoDB, and the tenant database deliberately holds no
 * copy of them.
 */
import { BadRequestError } from '@bmscore/shared';
import type { Role } from '@bmscore/control-plane';
import { toWorkspaceId, type Queryable, type WorkspaceMutationContext } from './types.js';
import { writeWorkspaceAudit } from './workspace-service.js';

export interface WorkspaceMember {
  workspaceId: number;
  userId: string;
  role: Role;
  createdAt: string;
}

interface MemberRow {
  workspace_id: string;
  user_id: string;
  role: string;
  created_at: Date | string;
}

function toMember(row: MemberRow): WorkspaceMember {
  return {
    workspaceId: toWorkspaceId(row.workspace_id),
    userId: row.user_id,
    role: row.role as Role,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function listMembers(db: Queryable, workspaceId: number): Promise<WorkspaceMember[]> {
  const result = await db.query<MemberRow>(
    `SELECT workspace_id::text AS workspace_id, user_id, role, created_at
       FROM core.workspace_members
      WHERE workspace_id = $1
      ORDER BY role DESC, user_id`,
    [workspaceId],
  );
  return result.rows.map(toMember);
}

/**
 * Adds a member, or changes an existing member's role.
 *
 * Upsert rather than insert-or-fail: "make this person an admin here" should not depend
 * on whether they already had a lower role, and a UI that has to decide between POST and
 * PATCH to express one intent gets it wrong eventually.
 */
export async function putMember(
  db: Queryable,
  workspaceId: number,
  userId: string,
  role: Role,
  context: WorkspaceMutationContext,
): Promise<WorkspaceMember> {
  if (userId.trim().length === 0) throw new BadRequestError('A user id is required');

  const result = await db.query<MemberRow>(
    `INSERT INTO core.workspace_members (workspace_id, user_id, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (workspace_id, user_id)
       DO UPDATE SET role = EXCLUDED.role, updated_at = now()
     RETURNING workspace_id::text AS workspace_id, user_id, role, created_at`,
    [workspaceId, userId, role],
  );

  const row = result.rows[0];
  if (!row) throw new Error('INSERT ... RETURNING produced no row');

  await writeWorkspaceAudit(
    db,
    context,
    'workspace.member_added',
    String(workspaceId),
    { user_id: userId, role },
    workspaceId,
  );

  return toMember(row);
}

/**
 * Removes a member.
 *
 * Removing the last member is allowed. It does not strand the workspace, because
 * organisation owners and admins reach every workspace implicitly — which is the same
 * escape hatch that lets a freshly created workspace be entered before it has any
 * members at all.
 */
export async function removeMember(
  db: Queryable,
  workspaceId: number,
  userId: string,
  context: WorkspaceMutationContext,
): Promise<void> {
  await db.query(`DELETE FROM core.workspace_members WHERE workspace_id = $1 AND user_id = $2`, [
    workspaceId,
    userId,
  ]);

  await writeWorkspaceAudit(
    db,
    context,
    'workspace.member_removed',
    String(workspaceId),
    { user_id: userId },
    workspaceId,
  );
}
