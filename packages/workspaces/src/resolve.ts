/**
 * Turning (authenticated user, already-resolved tenant, requested workspace) into a scope.
 *
 * This is the second gate and it is never the first. Organisation membership is resolved
 * before anything here runs, by `TenantRuntimeResolver` against DynamoDB, and that
 * remains the only thing that turns a browser-supplied organisation id into access
 * (`decisions.md` invariant 3). A browser-supplied *workspace* key gets exactly the same
 * treatment for exactly the same reason: it is a request, resolved server-side against
 * `core.workspace_members`, and it is never proof of anything on its own.
 *
 * ## The ordering is load-bearing, not incidental
 *
 * Tenant first, workspace second. Because the tenant check runs first, a request for
 * another *tenant's* organisation id still fails as `TenantAccessDeniedError` (403),
 * which is what `scripts/verify-tenant-isolation.ts` asserts. Reversing the two would
 * turn those into the 404 this file returns for an unknown workspace, and would quietly
 * break the launch-blocking gate while every test that only checks "it was refused"
 * carried on passing.
 *
 * ## Why a missing workspace is 404 and not 403
 *
 * The same non-enumeration reasoning as `ControlPlaneTenantRuntimeResolver`: refusing
 * identically whether the workspace does not exist or merely is not yours means a member
 * of one workspace cannot map out the others by asking for them one at a time.
 *
 * ## Nothing here is cached
 *
 * Deliberately. `resolveTenant` re-resolves membership on every request too. This is two
 * indexed lookups on a connection the caller has already warmed, and a cached
 * authorisation decision is the precise subject of `decisions.md` §6.1. If it ever
 * measures hot, cache the *workspace row* — id, key, name, near-immutable — and never
 * the membership or the shares.
 */
import { NotFoundError } from '@bmscore/shared';
import { canAdministerOrganisation, hasAtLeastRole, type Role } from '@bmscore/control-plane';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import { loadReachableSet } from './reachable.js';
import { WorkspaceScope } from './scope.js';
import { toWorkspaceId, type Queryable } from './types.js';

export interface ResolveWorkspaceInput {
  db: Queryable;
  /** The runtime `TenantRuntimeResolver` has already produced. */
  runtime: TenantRuntime;
  /** Cognito `sub`. */
  userId: string;
  /** The caller's role in the *organisation*, from the membership already resolved. */
  organisationRole: Role;
  /** The workspace key from the URL. A request, not an authorisation. */
  workspaceKey: string;
}

interface WorkspaceMembershipRow {
  id: string;
  key: string;
  name: string;
  role: string | null;
}

/**
 * One query, one round trip. The LEFT JOIN is what lets an organisation admin resolve a
 * workspace they hold no membership row for, without a second query and without a second
 * code path.
 */
const RESOLVE_SQL = `
  SELECT w.id::text AS id,
         w.key      AS key,
         w.name     AS name,
         m.role     AS role
    FROM core.workspaces w
    LEFT JOIN core.workspace_members m
      ON m.workspace_id = w.id AND m.user_id = $2
   WHERE w.key = $1
`;

/**
 * The caller's effective role in a workspace, or `undefined` if they cannot reach it.
 *
 * Organisation `owner`/`admin` are implicitly admin in every workspace of their
 * organisation. That escape hatch exists so nobody can lock themselves out of their own
 * tenant — a workspace is created before it has members, and an owner who could not
 * enter it would have created something unreachable.
 *
 * Note what this is *not*: it is not a bypass. The admin is handed a computed **role
 * value**, and everything downstream sees an ordinary role. There is no
 * `if (isOrganisationAdmin)` branch anywhere past this function, so there is no second
 * path that could drift from the first — the mistake `decisions.md` §6.2 describes as
 * "conditional correctness that survives review and fails in production two years later".
 *
 * An explicit membership wins when it is *higher* than the implied one, so an
 * organisation admin who is also workspace owner is treated as owner.
 */
export function effectiveWorkspaceRole(
  organisationRole: Role,
  membershipRole: Role | undefined,
): Role | undefined {
  const implied = canAdministerOrganisation(organisationRole) ? organisationRole : undefined;
  if (!membershipRole) return implied;
  if (!implied) return membershipRole;
  return hasAtLeastRole(membershipRole, implied) ? membershipRole : implied;
}

/** Resolves the workspace named in a request, or refuses. */
export async function resolveWorkspaceAccess(input: ResolveWorkspaceInput): Promise<WorkspaceScope> {
  const { db, runtime, userId, organisationRole, workspaceKey } = input;

  const result = await db.query<WorkspaceMembershipRow>(RESOLVE_SQL, [workspaceKey, userId]);
  const row = result.rows[0];

  const role = row
    ? effectiveWorkspaceRole(organisationRole, parseRole(row.role))
    : // Unknown workspace and unreachable workspace must be indistinguishable, so the
      // absent row falls through to the same refusal below rather than its own message.
      undefined;

  if (!row || !role) {
    throw new NotFoundError(`No such workspace: "${workspaceKey}"`);
  }

  const workspaceId = toWorkspaceId(row.id);
  const reachable = await loadReachableSet(db, workspaceId);

  return new WorkspaceScope(runtime, workspaceId, row.key, row.name, role, reachable);
}

/**
 * The column is a free-text `TEXT` with a CHECK constraint, so it arrives as a string.
 * An unrecognised value is treated as no membership rather than trusted — a role the
 * code does not know cannot be ranked, and guessing would rank it as something.
 */
function parseRole(value: string | null): Role | undefined {
  if (value === 'owner' || value === 'admin' || value === 'member') return value;
  return undefined;
}
