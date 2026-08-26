/**
 * Checking that a workflow's step references point at things that exist and are reachable.
 *
 * `WorkflowDefinitionSchema` validates the step *graph* — no duplicate ids, every `next`
 * naming a real step — and deliberately nothing else: it is a pure Zod schema with no
 * database access. Collection, agent and workflow keys have never been checked at all,
 * and until workspaces arrived the only consequence was a run that failed at the step
 * that named a typo. Now a reference can also point somewhere the workflow may not
 * reach, which is worth catching earlier and worth saying precisely.
 *
 * ## Publish, not save
 *
 * `decisions.md` §2.3: editing writes a draft, and publishing changes what runs. Refusing
 * to *save* a draft that mentions a collection you are about to create would be hostile —
 * people build workflows and schemas in whatever order suits them. Publishing is the
 * moment a definition becomes something that executes, which is exactly when its
 * references have to be real.
 *
 * ## And run time as well, which is not redundant
 *
 * Publish-time validation is a snapshot: a share can be revoked, a collection dropped or
 * an agent archived afterwards. The run-time resolution in `node-registry` is what makes
 * reachability an invariant rather than a one-off check — every reference there resolves
 * through a scope-carrying call that already throws. This function exists so that the
 * common case fails at the Publish button, naming the step, instead of halfway through a
 * run at two in the morning. Same split as `setPermissions` and `loadPermissions`: one
 * place gives a good error, the other gives correctness.
 */
import { BadRequestError } from '@bmscore/shared';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { Queryable } from '@bmscore/records';
import type { WorkflowDefinition } from './definition.js';

interface Reference {
  stepId: string;
  kind: 'collection' | 'agent' | 'workflow';
  key: string;
}

/** Every key a definition names, with the step that names it. */
export function referencesOf(definition: WorkflowDefinition): Reference[] {
  const references: Reference[] = [];

  for (const step of definition.steps) {
    switch (step.type) {
      case 'record.find':
      case 'record.create':
      case 'record.update':
      case 'wait.record':
        references.push({ stepId: step.id, kind: 'collection', key: step.collection });
        break;
      case 'agent.run':
        references.push({ stepId: step.id, kind: 'agent', key: step.agent_key });
        break;
      case 'workflow.start':
        references.push({ stepId: step.id, kind: 'workflow', key: step.workflow_key });
        break;
      default:
        break;
    }
  }

  // Triggers name a collection too, but they are rows rather than steps and are created
  // through `createTrigger`, so they are validated where they are written.
  return references;
}

/**
 * Throws unless every reference resolves inside the scope.
 *
 * Collections may be reached through a share; agents and workflows may not, because
 * neither is shareable in v1. That asymmetry is the whole reason the three kinds are
 * resolved by separate queries rather than one clever join.
 */
export async function validateReferences(
  db: Queryable,
  scope: WorkspaceScope,
  definition: WorkflowDefinition,
): Promise<void> {
  const references = referencesOf(definition);
  if (references.length === 0) return;

  const problems: string[] = [];

  const collections = new Set(references.filter((r) => r.kind === 'collection').map((r) => r.key));
  if (collections.size > 0) {
    // Own workspace, plus anything shared in — the same set `MetadataCache` would show.
    const found = await db.query<{ key: string }>(
      `SELECT c.key
         FROM core.collections c
        WHERE c.key = ANY($1::text[])
          AND (
            c.workspace_id = $2
            OR EXISTS (
              SELECT 1 FROM core.resource_shares s
               WHERE s.collection_id = c.id
                 AND s.grantee_workspace_id = $2
                 AND s.can_read
            )
          )`,
      [[...collections], scope.workspaceId],
    );
    const reachable = new Set(found.rows.map((row) => row.key));
    for (const reference of references) {
      if (reference.kind === 'collection' && !reachable.has(reference.key)) {
        problems.push(`step "${reference.stepId}" refers to collection "${reference.key}"`);
      }
    }
  }

  const agents = new Set(references.filter((r) => r.kind === 'agent').map((r) => r.key));
  if (agents.size > 0) {
    const found = await db.query<{ key: string }>(
      `SELECT key FROM core.agents WHERE key = ANY($1::text[]) AND workspace_id = $2`,
      [[...agents], scope.workspaceId],
    );
    const reachable = new Set(found.rows.map((row) => row.key));
    for (const reference of references) {
      if (reference.kind === 'agent' && !reachable.has(reference.key)) {
        problems.push(`step "${reference.stepId}" refers to agent "${reference.key}"`);
      }
    }
  }

  const workflows = new Set(references.filter((r) => r.kind === 'workflow').map((r) => r.key));
  if (workflows.size > 0) {
    const found = await db.query<{ key: string }>(
      `SELECT key FROM core.workflows WHERE key = ANY($1::text[]) AND workspace_id = $2`,
      [[...workflows], scope.workspaceId],
    );
    const reachable = new Set(found.rows.map((row) => row.key));
    for (const reference of references) {
      if (reference.kind === 'workflow' && !reachable.has(reference.key)) {
        problems.push(`step "${reference.stepId}" refers to workflow "${reference.key}"`);
      }
    }
  }

  if (problems.length > 0) {
    // One message naming every problem, rather than failing on the first: someone fixing
    // a workflow wants the whole list, not one round trip per typo. It says "cannot be
    // reached" rather than "does not exist" because from inside this workspace those are
    // the same fact, and distinguishing them would describe the tenant's other workspaces.
    throw new BadRequestError(
      `This workflow cannot be published because ${problems.join('; ')} — which this workspace cannot reach.`,
    );
  }
}
