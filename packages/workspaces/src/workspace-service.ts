/**
 * Creating, listing and reading workspaces.
 *
 * Free functions taking a `Queryable`, matching `@bmscore/workflows`'s repository rather
 * than the class-with-a-connection-manager shape used by `RecordEngine`. The caller
 * supplies the connection and owns the transaction, which is what keeps this package
 * free of any dependency on `@bmscore/tenant-db` or `@bmscore/records` — and therefore
 * free of the cycle that would otherwise exist, since `records` depends on this.
 *
 * ## Creating a workspace is an organisation action, not a workspace action
 *
 * `createWorkspace` takes a `TenantRuntime`, not a `WorkspaceScope`, and that is not an
 * oversight: you are creating a workspace you do not yet belong to, so there is no scope
 * to be in. It is the one legitimate unscoped entry point in the whole feature, gated at
 * the route by the organisation-level role check instead. Every other function here
 * either reads (and filters by what the caller can reach) or is likewise organisation
 * business.
 */
import {
  BadRequestError,
  NotFoundError,
  PlanLimitExceededError,
  slugify,
  uniqueKey,
} from '@bmscore/shared';
import { planFor, type PlanKey } from '@bmscore/control-plane';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import { loadReachableSet } from './reachable.js';
import { systemScope, type WorkspaceScope } from './scope.js';
import { toWorkspaceId, type Queryable, type WorkspaceMutationContext, type WorkspaceSummary } from './types.js';

const WORKSPACE_COLUMNS = `
  w.id::text     AS id,
  w.key          AS key,
  w.name         AS name,
  w.description  AS description,
  w.is_default   AS is_default,
  w.created_at   AS created_at
`;

interface WorkspaceRow {
  id: string;
  key: string;
  name: string;
  description: string | null;
  is_default: boolean;
  created_at: Date | string;
}

function toSummary(row: WorkspaceRow): WorkspaceSummary {
  return {
    id: toWorkspaceId(row.id),
    key: row.key,
    name: row.name,
    description: row.description,
    isDefault: row.is_default,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** Every workspace in the tenant. Callers filter to what the user may reach. */
export async function listAllWorkspaces(db: Queryable): Promise<WorkspaceSummary[]> {
  const result = await db.query<WorkspaceRow>(
    `SELECT ${WORKSPACE_COLUMNS} FROM core.workspaces w ORDER BY w.is_default DESC, w.name`,
  );
  return result.rows.map(toSummary);
}

/**
 * The workspaces one user may enter, which is not the same list.
 *
 * An organisation admin sees all of them — the same implicit access
 * `effectiveWorkspaceRole` grants, expressed here as a SQL predicate so the listing and
 * the resolver cannot disagree about who can reach what.
 */
export async function listWorkspacesForUser(
  db: Queryable,
  userId: string,
  isOrganisationAdmin: boolean,
): Promise<WorkspaceSummary[]> {
  const result = await db.query<WorkspaceRow>(
    `SELECT ${WORKSPACE_COLUMNS}
       FROM core.workspaces w
      WHERE $2::boolean
         OR EXISTS (
              SELECT 1 FROM core.workspace_members m
               WHERE m.workspace_id = w.id AND m.user_id = $1
            )
      ORDER BY w.is_default DESC, w.name`,
    [userId, isOrganisationAdmin],
  );
  return result.rows.map(toSummary);
}

export interface CreateWorkspaceInput {
  name: string;
  description?: string;
}

/**
 * Creates a workspace, refusing if the tenant's plan is already at its cap.
 *
 * **Must run inside a transaction** — pass the `PoolClient`, not the pool. The advisory
 * lock is transaction-scoped and released on commit, and without it two concurrent
 * creates both count `n`, both find `n < limit`, and both insert, putting the tenant one
 * over its plan. Advisory locks are already the idiom here: `runTenantMigrations` uses
 * one for the same class of race.
 *
 * The limit is read from the plan on the runtime rather than from a second control-plane
 * call — which is exactly the second reader `TenantRuntime.planKey`'s own comment
 * anticipated when it explained why the field is carried at all.
 */
export async function createWorkspace(
  client: Queryable,
  runtime: TenantRuntime,
  input: CreateWorkspaceInput,
  context: WorkspaceMutationContext,
): Promise<WorkspaceSummary> {
  const name = input.name.trim();
  if (name.length === 0) throw new BadRequestError('Workspace name is required');

  // Serialises concurrent creates for this tenant. Transaction-scoped: released on
  // COMMIT or ROLLBACK, so there is nothing to leak and nothing to unlock by hand.
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('core.workspaces'))`);

  const existing = await client.query<{ key: string }>(`SELECT key FROM core.workspaces`);
  const limit = planLimitFor(runtime.planKey).workspaces;
  if (existing.rows.length >= limit) {
    throw new PlanLimitExceededError('workspaces', limit, existing.rows.length, runtime.planKey);
  }

  const taken = new Set(existing.rows.map((row) => row.key));
  const key = uniqueKey(slugify(name) || 'workspace', taken);

  const inserted = await client.query<WorkspaceRow>(
    `INSERT INTO core.workspaces (key, name, description, created_by)
     VALUES ($1, $2, $3, $4)
     RETURNING id::text AS id, key, name, description, is_default, created_at`,
    [key, name, input.description ?? null, context.actorId],
  );

  const row = inserted.rows[0];
  if (!row) throw new Error('INSERT ... RETURNING produced no row');

  const created = toSummary(row);
  await writeWorkspaceAudit(
    client,
    context,
    'workspace.created',
    row.id,
    { key, name },
    created.id,
  );

  return created;
}

export interface RenameWorkspaceInput {
  name?: string;
  description?: string | null;
}

/**
 * Renames a workspace, or changes its description.
 *
 * **The key does not change.** It is how every URL, every agent grant and every share
 * addresses the workspace, so re-deriving it from the new name would break links people
 * have bookmarked and, worse, silently change which workspace a stored path resolves to.
 * Same reasoning as `renameCollection`: a name is a label, a key is an identity.
 */
export async function renameWorkspace(
  db: Queryable,
  workspaceId: number,
  input: RenameWorkspaceInput,
  context: WorkspaceMutationContext,
): Promise<WorkspaceSummary> {
  const name = input.name?.trim();
  if (name !== undefined && name.length === 0) {
    throw new BadRequestError('Workspace name cannot be empty');
  }

  const result = await db.query<WorkspaceRow>(
    `UPDATE core.workspaces
        SET name = COALESCE($2, name),
            description = CASE WHEN $3::boolean THEN $4 ELSE description END,
            updated_at = now()
      WHERE id = $1
      RETURNING id::text AS id, key, name, description, is_default, created_at`,
    [workspaceId, name ?? null, input.description !== undefined, input.description ?? null],
  );

  const row = result.rows[0];
  if (!row) throw new NotFoundError(`No such workspace: ${String(workspaceId)}`);

  await writeWorkspaceAudit(
    db,
    context,
    'workspace.renamed',
    row.id,
    { name: row.name },
    workspaceId,
  );

  return toSummary(row);
}

/** The default workspace every migrated tenant has. Used where no workspace was named. */
export async function getDefaultWorkspace(db: Queryable): Promise<WorkspaceSummary> {
  const result = await db.query<WorkspaceRow>(
    `SELECT ${WORKSPACE_COLUMNS} FROM core.workspaces w WHERE w.is_default LIMIT 1`,
  );
  const row = result.rows[0];
  if (!row) {
    // The 0006 migration seeds it, so its absence means this database did not run the
    // migrations it claims to have run — a provisioning bug, not a missing feature.
    throw new Error('Tenant database has no default workspace; migrations did not complete');
  }
  return toSummary(row);
}

/** Resolves a workspace by key, for system paths whose payload carries the key. */
export async function getWorkspaceByKey(
  db: Queryable,
  key: string,
): Promise<WorkspaceSummary | undefined> {
  const result = await db.query<WorkspaceRow>(
    `SELECT ${WORKSPACE_COLUMNS} FROM core.workspaces w WHERE w.key = $1`,
    [key],
  );
  const row = result.rows[0];
  return row ? toSummary(row) : undefined;
}

/** Resolves a workspace by id, for system paths that carry an id rather than a key. */
export async function getWorkspaceById(
  db: Queryable,
  workspaceId: number,
): Promise<WorkspaceSummary | undefined> {
  const result = await db.query<WorkspaceRow>(
    `SELECT ${WORKSPACE_COLUMNS} FROM core.workspaces w WHERE w.id = $1`,
    [workspaceId],
  );
  const row = result.rows[0];
  return row ? toSummary(row) : undefined;
}

function planLimitFor(planKey: PlanKey) {
  return planFor(planKey).limits;
}

/**
 * Audit rows for workspace administration.
 *
 * Written here rather than through `@bmscore/records`'s `writeAuditEvent` for the same
 * reason `AgentService` has its own `writeAgentAudit`: it is one INSERT, and reaching for
 * it across a package boundary would invert this package's dependency direction.
 */
export async function writeWorkspaceAudit(
  db: Queryable,
  context: WorkspaceMutationContext,
  action: string,
  resourceId: string,
  metadata: Record<string, unknown>,
  workspaceId: number,
): Promise<void> {
  await db.query(
    `INSERT INTO core.audit_events
       (actor_type, actor_id, action, resource_type, resource_id, metadata, request_id, workspace_id)
     VALUES ('user', $1, $2, 'workspace', $3, $4::jsonb, $5, $6)`,
    [
      context.actorId,
      action,
      resourceId,
      JSON.stringify(metadata),
      context.requestId ?? null,
      workspaceId,
    ],
  );
}

/**
 * A scope for unattended work — the worker, a scheduled trigger, an operator script.
 *
 * Resolves the workspace (the tenant's default when none is named), loads its shares and
 * hands back a `WorkspaceScope`. The membership check is skipped because there is nobody
 * to check; the **shares are not**, because a workflow running unattended still writes
 * wherever its steps reach and must be bound by the same reachable set as a person in
 * that workspace.
 */
export async function resolveSystemScope(
  db: Queryable,
  runtime: TenantRuntime,
  workspaceId?: number,
): Promise<WorkspaceScope> {
  const workspace =
    workspaceId === undefined
      ? await getDefaultWorkspace(db)
      : ((await getWorkspaceById(db, workspaceId)) ??
        (() => {
          throw new Error(`Tenant database has no workspace ${String(workspaceId)}`);
        })());

  const reachable = await loadReachableSet(db, workspace.id);
  return systemScope(runtime, workspace, reachable);
}
