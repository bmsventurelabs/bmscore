/**
 * Reads and writes for the workflow tables (plan.md §30, lines 1289-1297).
 *
 * Draft-and-publish works the same way it does for agents (Appendix C5.2): editing a
 * workflow writes a new *version* row, and only publishing moves
 * `core.workflows.current_version`. Without that rule a published automation would change
 * behaviour the moment somebody typed into a form, and the Publish button would mean
 * nothing.
 */
import { ConflictError, NotFoundError } from '@bmscore/shared';
import type { Queryable } from '@bmscore/records';
import type { WorkspaceScope } from '@bmscore/workspaces';
import { validateReferences } from './validate-references.js';
import {
  TriggerConfigSchema,
  WorkflowDefinitionSchema,
  type WorkflowDefinition,
  type TriggerConfig,
  type WorkflowTriggerType,
} from './definition.js';

export interface WorkflowSummary {
  id: number;
  key: string;
  name: string;
  description: string | null;
  isEnabled: boolean;
  currentVersion: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowVersionRow {
  id: number;
  workflowId: number;
  version: number;
  definition: WorkflowDefinition;
  createdBy: string | null;
  createdAt: string;
}

export interface WorkflowTriggerRow {
  id: number;
  workflowId: number;
  triggerType: WorkflowTriggerType;
  config: TriggerConfig;
  isEnabled: boolean;
  externalId: string | null;
}

const WORKFLOW_COLUMNS = `
  id::text AS id, key, name, description, is_enabled, current_version,
  created_at, updated_at
`;

interface RawWorkflow {
  id: string;
  key: string;
  name: string;
  description: string | null;
  is_enabled: boolean;
  current_version: number | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toSummary(row: RawWorkflow): WorkflowSummary {
  return {
    id: Number(row.id),
    key: row.key,
    name: row.name,
    description: row.description,
    isEnabled: row.is_enabled,
    currentVersion: row.current_version,
    createdAt: String(
      row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    ),
    updatedAt: String(
      row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    ),
  };
}

export async function listWorkflows(
  db: Queryable,
  workspaceId: number,
): Promise<WorkflowSummary[]> {
  const result = await db.query<RawWorkflow>(
    `SELECT ${WORKFLOW_COLUMNS} FROM core.workflows WHERE workspace_id = $1 ORDER BY name`,
    [workspaceId],
  );
  return result.rows.map(toSummary);
}

export async function getWorkflowByKey(
  db: Queryable,
  key: string,
  workspaceId: number,
): Promise<WorkflowSummary> {
  const result = await db.query<RawWorkflow>(
    `SELECT ${WORKFLOW_COLUMNS} FROM core.workflows WHERE key = $1 AND workspace_id = $2`,
    [key, workspaceId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError(`No such workflow: "${key}"`);
  return toSummary(row);
}

export async function createWorkflow(
  db: Queryable,
  workspaceId: number,
  input: { key: string; name: string; description?: string | null },
): Promise<WorkflowSummary> {
  const result = await db.query<RawWorkflow>(
    // The conflict target follows the constraint: keys are unique per workspace, so two
    // departments may each have a `dispatch` workflow.
    `INSERT INTO core.workflows (workspace_id, key, name, description)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (workspace_id, key) DO NOTHING
     RETURNING ${WORKFLOW_COLUMNS}`,
    [workspaceId, input.key, input.name, input.description ?? null],
  );

  const row = result.rows[0];
  if (!row) throw new ConflictError(`A workflow with the key "${input.key}" already exists.`);
  return toSummary(row);
}

/**
 * Saves a draft — a new version row that nothing runs yet.
 *
 * The version number is allocated from the existing rows rather than from
 * `current_version`, so saving a second draft after publishing the first does not
 * collide with it.
 */
export async function saveDraft(
  db: Queryable,
  workflowId: number,
  definition: WorkflowDefinition,
  createdBy: string | null,
): Promise<WorkflowVersionRow> {
  const parsed = WorkflowDefinitionSchema.parse(definition);

  const result = await db.query<{
    id: string;
    workflow_id: string;
    version: number;
    definition: unknown;
    created_by: string | null;
    created_at: Date | string;
  }>(
    `INSERT INTO core.workflow_versions (workflow_id, version, definition, created_by)
     VALUES (
       $1,
       COALESCE((SELECT MAX(version) FROM core.workflow_versions WHERE workflow_id = $1), 0) + 1,
       $2::jsonb,
       $3
     )
     RETURNING id::text AS id, workflow_id::text AS workflow_id, version, definition,
               created_by, created_at`,
    [workflowId, JSON.stringify(parsed), createdBy],
  );

  const row = result.rows[0];
  if (!row) throw new Error('workflow version INSERT returned no row');

  return {
    id: Number(row.id),
    workflowId: Number(row.workflow_id),
    version: row.version,
    definition: WorkflowDefinitionSchema.parse(row.definition),
    createdBy: row.created_by,
    createdAt: String(
      row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    ),
  };
}

/**
 * Makes a version live.
 *
 * Validates the definition's references first — see `validate-references.ts` for why this
 * happens at publish rather than at save.
 *
 * `scope` is **required**, deliberately. It was briefly optional, so that a caller with
 * no user context need not fabricate one, and that immediately bit: an existing caller
 * passing a stray fourth argument had it silently absorbed, and validation then ran
 * against a workspace of `undefined` and rejected everything. An optional parameter that
 * quietly skips a security check is the same shape of mistake as an optional
 * `workspaceId` on `TenantRuntime` — it makes the check something you can forget rather
 * than something you must decide.
 */
export async function publishVersion(
  db: Queryable,
  workflowId: number,
  version: number,
  scope: WorkspaceScope,
): Promise<void> {
  const pending = await db.query<{ definition: unknown }>(
    `SELECT definition FROM core.workflow_versions WHERE workflow_id = $1 AND version = $2`,
    [workflowId, version],
  );
  const definition = pending.rows[0]?.definition;
  if (definition) {
    await validateReferences(db, scope, WorkflowDefinitionSchema.parse(definition));
  }

  const result = await db.query(
    `UPDATE core.workflows w
        SET current_version = $2, updated_at = now()
      WHERE w.id = $1
        AND EXISTS (
          SELECT 1 FROM core.workflow_versions v
           WHERE v.workflow_id = $1 AND v.version = $2
        )`,
    [workflowId, version],
  );

  if (result.rowCount === 0) {
    throw new NotFoundError(`Workflow ${String(workflowId)} has no version ${String(version)}.`);
  }
}

export async function getPublishedDefinition(
  db: Queryable,
  workflowKey: string,
  workspaceId: number,
): Promise<{ workflow: WorkflowSummary; version: number; definition: WorkflowDefinition }> {
  const workflow = await getWorkflowByKey(db, workflowKey, workspaceId);

  if (workflow.currentVersion === null) {
    throw new ConflictError(
      `Workflow "${workflowKey}" has not been published yet. Publish it before running it.`,
    );
  }
  if (!workflow.isEnabled) {
    throw new ConflictError(`Workflow "${workflowKey}" is disabled and cannot be run.`);
  }

  const result = await db.query<{ definition: unknown }>(
    `SELECT definition FROM core.workflow_versions WHERE workflow_id = $1 AND version = $2`,
    [workflow.id, workflow.currentVersion],
  );

  const row = result.rows[0];
  if (!row) {
    throw new NotFoundError(
      `Workflow "${workflowKey}" points at version ${String(workflow.currentVersion)}, which is missing.`,
    );
  }

  return {
    workflow,
    version: workflow.currentVersion,
    definition: WorkflowDefinitionSchema.parse(row.definition),
  };
}

export async function listVersions(
  db: Queryable,
  workflowId: number,
): Promise<{ version: number; createdBy: string | null; createdAt: string }[]> {
  const result = await db.query<{
    version: number;
    created_by: string | null;
    created_at: Date | string;
  }>(
    `SELECT version, created_by, created_at
       FROM core.workflow_versions
      WHERE workflow_id = $1
      ORDER BY version DESC`,
    [workflowId],
  );

  return result.rows.map((row) => ({
    version: row.version,
    createdBy: row.created_by,
    createdAt: String(
      row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    ),
  }));
}

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

interface RawTrigger {
  id: string;
  workflow_id: string;
  trigger_type: string;
  config: unknown;
  is_enabled: boolean;
  external_id: string | null;
}

function toTrigger(row: RawTrigger): WorkflowTriggerRow {
  return {
    id: Number(row.id),
    workflowId: Number(row.workflow_id),
    triggerType: row.trigger_type as WorkflowTriggerType,
    config: TriggerConfigSchema.parse(row.config ?? {}),
    isEnabled: row.is_enabled,
    externalId: row.external_id,
  };
}

/**
 * Always table-qualified.
 *
 * `findMatchingTriggers` joins `core.workflows`, which also has `id`, `created_at` and
 * `updated_at`. An unqualified select list works fine against the single table and then
 * fails only on the joined query — as `column reference "id" is ambiguous`, at run time,
 * inside the worker. Qualifying everything means there is one column list and it is
 * correct in both places.
 */
const TRIGGER_COLUMNS = `
  t.id::text AS id, t.workflow_id::text AS workflow_id, t.trigger_type, t.config,
  t.is_enabled, t.external_id
`;

export async function listTriggers(
  db: Queryable,
  workflowId: number,
): Promise<WorkflowTriggerRow[]> {
  const result = await db.query<RawTrigger>(
    `SELECT ${TRIGGER_COLUMNS} FROM core.workflow_triggers t
      WHERE t.workflow_id = $1 ORDER BY t.id`,
    [workflowId],
  );
  return result.rows.map(toTrigger);
}

export async function createTrigger(
  db: Queryable,
  input: {
    workflowId: number;
    triggerType: WorkflowTriggerType;
    config: TriggerConfig;
    isEnabled?: boolean;
  },
): Promise<WorkflowTriggerRow> {
  const result = await db.query<RawTrigger>(
    `WITH t AS (
       INSERT INTO core.workflow_triggers (workflow_id, trigger_type, config, is_enabled)
       VALUES ($1, $2, $3::jsonb, $4)
       RETURNING *
     )
     SELECT ${TRIGGER_COLUMNS} FROM t`,
    [
      input.workflowId,
      input.triggerType,
      JSON.stringify(TriggerConfigSchema.parse(input.config)),
      input.isEnabled ?? true,
    ],
  );

  const row = result.rows[0];
  if (!row) throw new Error('workflow trigger INSERT returned no row');
  return toTrigger(row);
}

/** Records the EventBridge Scheduler schedule name for a scheduled trigger. */
export async function setTriggerExternalId(
  db: Queryable,
  triggerId: number,
  externalId: string | null,
): Promise<void> {
  await db.query(
    `UPDATE core.workflow_triggers SET external_id = $2, updated_at = now() WHERE id = $1`,
    [triggerId, externalId],
  );
}

export async function deleteTrigger(db: Queryable, triggerId: number): Promise<void> {
  await db.query(`DELETE FROM core.workflow_triggers WHERE id = $1`, [triggerId]);
}

/**
 * Enabled triggers matching a record event.
 *
 * The `fields` narrowing is applied here rather than in the worker so that "only when
 * Status changes" is one indexed query instead of a fetch-then-filter over every trigger
 * the tenant has.
 */
export async function findMatchingTriggers(
  db: Queryable,
  workspaceId: number,
  eventType: string,
  collection: string,
  changedFields: readonly string[],
): Promise<WorkflowTriggerRow[]> {
  const result = await db.query<RawTrigger>(
    `SELECT ${TRIGGER_COLUMNS}
       FROM core.workflow_triggers t
       JOIN core.workflows w ON w.id = t.workflow_id
      WHERE w.workspace_id = $4
        AND t.is_enabled
        AND w.is_enabled
        AND w.current_version IS NOT NULL
        AND t.trigger_type = $1
        AND COALESCE(t.config->>'collection', $2) = $2
        AND (
          t.config->'fields' IS NULL
          OR jsonb_array_length(t.config->'fields') = 0
          OR EXISTS (
            SELECT 1
              FROM jsonb_array_elements_text(t.config->'fields') AS f(name)
             WHERE f.name = ANY($3::text[])
          )
        )
      ORDER BY t.id`,
    [eventType, collection, [...changedFields], workspaceId],
  );

  return result.rows.map(toTrigger);
}
