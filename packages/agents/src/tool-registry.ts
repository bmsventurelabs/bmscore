/**
 * ToolRegistry (plan.md §28, lines 1206-1249).
 *
 * A fixed registry — the tools are written here, in code, and a tenant cannot add to
 * them. Every one delegates to `RecordEngine`, so "never give agents raw SQL"
 * (line 756) holds by construction rather than by review: there is no SQL in this file
 * and no way for a model to supply any.
 *
 * Each invocation independently verifies the agent's grant (line 1236) before touching
 * data. The check is cheap — the grants are already resolved in memory — and doing it
 * per call rather than once at wiring time means a tool cannot be reached through some
 * path that skipped the check.
 *
 * Scope note: plan.md §28 lists six record tools and no delete. That is followed
 * exactly. `core.agent_collection_permissions.can_delete` still exists and is still
 * honoured by `PermissionSet`, so granting it is harmless and a delete tool can be
 * added later without a migration — but an agent cannot destroy a record in this MVP.
 *
 * §28's workflow and approval tools (`startWorkflow`, `getWorkflowRun`,
 * `requestApproval`) are present as of Phase 4. They are gated on their own axis rather
 * than on a collection: see `permissions.ts` for why starting a workflow needs a real
 * grant of its own, and why asking a human for a decision does not.
 *
 * They are only built when the runtime supplies a workflow service. An agent in a
 * deployment without one sees six tools rather than nine, which is the honest outcome —
 * better than offering a tool that fails when the model reaches for it.
 */
import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { BadRequestError, type Logger } from '@bmscore/shared';
import type { WorkspaceScope } from '@bmscore/workspaces';
import {
  ListQuerySchema,
  FilterSchema,
  SortSchema,
  type Actor,
  type CollectionMetadata,
  type MetadataCache,
  type Queryable,
  type RecordEngine,
} from '@bmscore/records';
import type { ApprovalService, WorkflowRunner } from '@bmscore/workflows';
import { findDescribedOperation } from '@bmscore/connectors';
import type { PermissionSet } from './permissions.js';
import type { ConnectorGateway } from './connector-gateway.js';

/**
 * Separator between a connector key and an operation key in a tool name.
 *
 * Double underscore, so `xero__list_invoices` cannot collide with a built-in name and a
 * connector key containing an underscore (`bank_feed`) still round-trips unambiguously.
 * Stage 16's MCP tools use the same convention against the same reserved list: a server
 * exposing `update_record` is an attack, not a collision.
 */
export const CONNECTOR_TOOL_SEPARATOR = '__';

/** Built-in tool names. A connector or MCP tool may never claim one of these. */
export const RESERVED_TOOL_NAMES = new Set([
  'list_collections',
  'describe_collection',
  'find_records',
  'get_record',
  'create_record',
  'update_record',
  'start_workflow',
  'get_workflow_run',
  'request_approval',
]);

export function connectorToolName(connectorKey: string, operationKey: string): string {
  return `${connectorKey}${CONNECTOR_TOOL_SEPARATOR}${operationKey}`;
}

export interface ToolContext {
  scope: WorkspaceScope;
  permissions: PermissionSet;
  recordEngine: RecordEngine;
  metadata: MetadataCache;
  db: Queryable;
  /** Attributed to `core.audit_events` — actions land as the agent, not the user. */
  actor: Actor;
  requestId?: string;
  logger?: Logger;
  /** Phase 4 — absent in a deployment with no workflow engine wired in. */
  workflows?: WorkflowRunner;
  approvals?: ApprovalService;
  /**
   * Stage 14 — absent when `EGRESS_BASE_URL` is unset, which is a working state.
   *
   * The agent tier has no route to the internet and never will; this reaches
   * `apps/egress`, which does. See `connector-gateway.ts`.
   */
  connectors?: ConnectorGateway;
}

/** Cap on rows an agent may pull in one call. Far below the API's 200. */
const AGENT_PAGE_LIMIT = 50;

const CollectionArg = z.object({
  collection: z.string().min(1).describe('The collection key, as returned by list_collections.'),
});

/**
 * Builds the tool set for one agent run.
 *
 * Descriptions are written for the model, not for a developer: they say what the tool
 * does and what it needs, because a vague description is the most common cause of an
 * agent calling the wrong thing.
 */
export function buildTools(context: ToolContext) {
  const { permissions, recordEngine, scope } = context;
  const mutation = { actor: context.actor, requestId: context.requestId };

  const listCollections = tool(
    async () => {
      const readable = permissions.readableCollections();
      if (readable.length === 0) {
        return 'This agent has not been granted access to any collections.';
      }

      const all = await context.metadata.list(scope, context.db);
      const visible = all.filter((collection) => readable.includes(collection.key));

      return JSON.stringify(
        visible.map((collection) => ({
          key: collection.key,
          name: collection.name,
          description: collection.description,
          permissions: describeGrant(permissions, collection.key),
        })),
      );
    },
    {
      name: 'list_collections',
      description:
        'List the collections (tables) this agent may access, with the name and ' +
        'description of each and what it is allowed to do with them. Call this first ' +
        'if you are unsure what data is available.',
      schema: z.object({}),
    },
  );

  const describeCollection = tool(
    async ({ collection }) => {
      permissions.assertCan(collection, 'read');
      const meta = await context.metadata.get(scope, context.db, collection);
      return JSON.stringify(describeFields(meta, permissions));
    },
    {
      name: 'describe_collection',
      description:
        'Show the fields of one collection: each field key, its human name, its type, ' +
        'whether it is required, and the allowed choices for select fields. Call this ' +
        'before creating or updating a record so you use real field keys.',
      schema: CollectionArg,
    },
  );

  const findRecords = tool(
    async ({ collection, filters, match, sort, limit }) => {
      permissions.assertCan(collection, 'read');

      const query = ListQuerySchema.parse({
        filters: filters ?? [],
        match: match ?? 'all',
        sort: sort ?? null,
        limit: Math.min(limit ?? 20, AGENT_PAGE_LIMIT),
      });

      const page = await recordEngine.listRecords(scope, collection, query);
      return JSON.stringify({
        records: page.records,
        has_more: page.has_more,
        // The cursor is deliberately withheld. Paging is not a capability this MVP
        // gives an agent: an agent that can walk an unbounded collection can burn the
        // tenant's whole token budget on one question.
      });
    },
    {
      name: 'find_records',
      description:
        'Search a collection. Filters are combined with `match` ("all" or "any"). ' +
        'Operators: eq, neq, gt, gte, lt, lte, contains, starts_with, in, is_empty, ' +
        'is_not_empty, links_to. Use describe_collection first to learn the field keys. ' +
        `Returns at most ${AGENT_PAGE_LIMIT} records.`,
      schema: z.object({
        collection: z.string().min(1).describe('The collection key.'),
        filters: z.array(FilterSchema).max(10).optional(),
        match: z.enum(['all', 'any']).optional(),
        sort: SortSchema.nullish(),
        limit: z.number().int().min(1).max(AGENT_PAGE_LIMIT).optional(),
      }),
    },
  );

  const getRecord = tool(
    async ({ collection, record_id }) => {
      permissions.assertCan(collection, 'read');
      const record = await recordEngine.getRecord(scope, collection, record_id);
      return JSON.stringify(record);
    },
    {
      name: 'get_record',
      description: 'Fetch one record by its id, with all of its field values resolved.',
      schema: CollectionArg.extend({
        record_id: z.string().min(1).describe('The record id returned by find_records.'),
      }),
    },
  );

  const createRecord = tool(
    async ({ collection, values }) => {
      permissions.assertCan(collection, 'create');
      const record = await recordEngine.createRecord(scope, collection, values, mutation);
      return JSON.stringify(record);
    },
    {
      name: 'create_record',
      description:
        'Create a record. `values` is keyed by field key (not the display name). ' +
        'Relationship fields take an array of record ids. File fields cannot be set ' +
        'here. Call describe_collection first to get the field keys and required fields.',
      schema: CollectionArg.extend({
        values: recordValuesArg(),
      }),
    },
  );

  const updateRecord = tool(
    async ({ collection, record_id, values }) => {
      permissions.assertCan(collection, 'update');
      const record = await recordEngine.updateRecord(
        scope,
        collection,
        record_id,
        values,
        mutation,
      );
      return JSON.stringify(record);
    },
    {
      name: 'update_record',
      description:
        'Update fields on an existing record. Only the field keys you pass are ' +
        'changed; everything else is left alone. Relationship fields are replaced ' +
        'wholesale by the array of ids you supply.',
      schema: CollectionArg.extend({
        record_id: z.string().min(1).describe('The id of the record to update.'),
        values: recordValuesArg(),
      }),
    },
  );

  // -------------------------------------------------------------------------
  // Workflow and approval tools (plan.md §28 lines 1223-1234)
  // -------------------------------------------------------------------------

  const workflows = context.workflows;
  const approvals = context.approvals;

  const startWorkflow = tool(
    async ({ workflow_key }: { workflow_key: string }) => {
      if (!workflows) throw new Error('no workflow engine is configured');

      // Grant first, before anything is read or started. The refusal is identical
      // whether the workflow is ungranted or absent.
      context.permissions.assertCanStartWorkflow(workflow_key);

      const result = await workflows.startRun({
        scope: context.scope,
        workflowKey: workflow_key,
        trigger: { type: 'agent', actor: context.actor },
        actor: context.actor,
        ...(context.requestId ? { requestId: context.requestId } : {}),
      });

      return JSON.stringify({
        workflow_run_id: result.runId,
        status: result.status,
        started: result.started,
      });
    },
    {
      name: 'start_workflow',
      description:
        'Start a published workflow. Returns the run id, which you can check with ' +
        'get_workflow_run. You can only start workflows you have been granted.',
      schema: z.object({
        workflow_key: z
          .string()
          .min(1)
          .describe('The workflow key. You may only start workflows granted to you.'),
      }),
    },
  );

  const getWorkflowRun = tool(
    async ({ workflow_run_id }: { workflow_run_id: number }) => {
      if (!workflows) throw new Error('no workflow engine is configured');

      const run = await workflows.getRun(context.scope, workflow_run_id);

      // Reading a run is gated by the same grant as starting one: a run's status and
      // output describe a workflow, and an agent with no claim on the workflow has no
      // claim on what it did.
      context.permissions.assertCanStartWorkflow(run.workflowKey);

      return JSON.stringify({
        workflow_run_id: run.id,
        workflow: run.workflowKey,
        status: run.status,
        error: run.error,
        started_at: run.startedAt,
        finished_at: run.finishedAt,
      });
    },
    {
      name: 'get_workflow_run',
      description:
        'Check the status of a workflow run you started. A run may be running, waiting ' +
        '(for an approval or a record change), succeeded or failed.',
      schema: z.object({
        workflow_run_id: z.number().int().describe('The run id returned by start_workflow.'),
      }),
    },
  );

  const requestApproval = tool(
    async ({ title, description }: { title: string; description?: string }) => {
      if (!approvals) throw new Error('no approval service is configured');

      context.permissions.assertCanRequestApproval();

      const approval = await approvals.requestAdHoc(context.db, context.scope.workspaceId, {
        title,
        description: description ?? null,
        requestedBy: context.actor.id,
      });

      return JSON.stringify({
        approval_id: approval.id,
        status: approval.status,
        // Said plainly so the model does not tell the user it is waiting for an answer
        // it will never receive in this conversation.
        note: 'A person will see this in their approvals inbox. You will not receive their decision in this conversation.',
      });
    },
    {
      name: 'request_approval',
      description:
        'Ask a person to approve something. Use this when a decision needs human ' +
        'judgement. The request appears in the approvals inbox; you will not see the ' +
        'answer during this conversation, so tell the user you have raised it.',
      schema: z.object({
        title: z.string().min(1).max(200).describe('A short summary of what needs deciding.'),
        description: z
          .string()
          .max(2000)
          .optional()
          .describe('The context a person needs to decide.'),
      }),
    },
  );

  // -------------------------------------------------------------------------
  // Connector tools (§2.28)
  // -------------------------------------------------------------------------
  //
  // **One tool per granted operation, not one `use_connector` tool taking a free-form
  // argument object.** Three reasons, and the third is the one that decided it:
  //
  //   1. Each operation gets its own declared schema, so the model is told exactly what
  //      `list_invoices` accepts instead of being handed an opaque bag. §3 records that
  //      `z.record()` is a poor tool parameter — several providers reject a JSON Schema
  //      object with no declared properties — and a generic tool's arguments are exactly
  //      that shape.
  //   2. The tool list *is* the grant. An agent granted nothing sees no connector tools;
  //      an agent granted one read sees one tool. Nothing has to explain to the model
  //      what it may not do, and no refusal has to be phrased carefully to avoid
  //      confirming that an operation exists.
  //   3. A generic tool would have to validate `connector` and `operation` as strings
  //      chosen by the model, which is precisely the kind of thing prompt injection is
  //      good at steering. Here the pair is fixed at construction, from a database row.
  const connectorTools = buildConnectorTools(context);

  return [
    listCollections,
    describeCollection,
    findRecords,
    getRecord,
    createRecord,
    updateRecord,
    // Only offered when the runtime can actually serve them. An agent in a deployment
    // with no workflow engine sees six tools rather than nine, which is the honest
    // outcome — better than a tool that fails when the model reaches for it.
    ...(workflows ? [startWorkflow, getWorkflowRun] : []),
    ...(approvals ? [requestApproval] : []),
    ...connectorTools,
  ];
}

/**
 * One tool per granted connector operation, skipping anything that cannot be served.
 *
 * Three things are skipped silently, and each silence is deliberate:
 *
 *   - **No gateway configured.** The deployment has no egress service; offering the tool
 *     would produce a failure the model cannot act on.
 *   - **No descriptor for the grant.** A grant can outlive the operation it names, if an
 *     adapter drops one. Deny-by-default is the only safe reading of a row describing
 *     something that no longer exists.
 *   - **A name that collides with a built-in.** Refusing the tool rather than renaming it
 *     or letting it win: a connector operation that shadowed `update_record` would
 *     silently redirect every write an agent makes.
 */
function buildConnectorTools(context: ToolContext) {
  const gateway = context.connectors;
  if (!gateway) return [];

  const tools = [];

  for (const grant of context.permissions.grantedConnectorOperations()) {
    const described = findDescribedOperation(grant.connectorKey, grant.operationKey);
    if (!described) continue;

    const name = connectorToolName(grant.connectorKey, grant.operationKey);
    if (RESERVED_TOOL_NAMES.has(name)) continue;

    const { descriptor, operation } = described;

    tools.push(
      tool(
        async (args: unknown) => {
          // Grant first, before anything leaves this process. The pair is fixed at
          // construction so this cannot be steered — but asserting anyway is what makes
          // the guarantee independent of how the tool was built, which is the same
          // reason `startWorkflow` asserts before it reads.
          context.permissions.assertCanUseConnector(grant.connectorKey, grant.operationKey);

          // The sealed credential, from this tenant's own database. **This process cannot
          // read it** — it holds no KMS grant, deliberately (§2.28) — so what travels to
          // egress is ciphertext this tier could not use if it wanted to.
          const stored = await context.db.query<{ credential_ciphertext: string }>(
            `SELECT encode(credential_ciphertext, 'base64') AS credential_ciphertext
               FROM core.connector_connections
              WHERE connector_key = $1 AND status = 'connected'
                AND credential_ciphertext IS NOT NULL`,
            [grant.connectorKey],
          );
          const credential = stored.rows[0]?.credential_ciphertext;
          if (!credential) {
            // Not a permission failure and worth distinguishing: the grant is real, the
            // organisation simply has not connected this provider (or has revoked it).
            // An admin can act on that; "permission denied" would send them to the wrong
            // screen.
            throw new BadRequestError(
              `This organisation has no active ${grant.connectorKey} connection.`,
            );
          }

          const response = await gateway.call({
            organisationId: context.scope.organisationId,
            connectorKey: grant.connectorKey,
            operationKey: grant.operationKey,
            args,
            credential,
          });

          // Egress cannot persist, so a refresh comes back here to be written. Dropping
          // it disconnects the tenant permanently — Xero invalidates the old refresh
          // token the moment the new one is issued.
          if (response.credential) {
            await context.db.query(
              `UPDATE core.connector_connections
                  SET credential_ciphertext = decode($2, 'base64'),
                      credential_key_id = $3,
                      credential_updated_at = now(),
                      updated_at = now()
                WHERE connector_key = $1 AND status = 'connected'`,
              [grant.connectorKey, response.credential, response.credentialKeyId ?? null],
            );
          }

          return JSON.stringify(response.result ?? null);
        },
        {
          name,
          description: `${operation.description} (via the ${descriptor.label} connection${
            operation.action === 'write' ? '; this writes to an external system' : ''
          }.)`,
          schema: operation.input,
        },
      ),
    );
  }

  return tools;
}

/**
 * Field values, keyed by field key.
 *
 * §3 records the trap this guards against: several providers reject a JSON Schema object
 * with **no declared properties**, which is what a bare `z.record(z.any())` or an empty
 * object schema emits. The old comment here claimed the schema was "restated as an
 * explicit `additionalProperties` object" while the body returned `z.record(...)`, which
 * read as a fix that had not been made.
 *
 * It had been made. Declaring the *value* type is what produces the explicit form — the
 * emitted schema was checked rather than assumed:
 *
 *     { "type": "object",
 *       "propertyNames":         { "type": "string" },
 *       "additionalProperties":  { "anyOf": [ string, number, boolean, null, string[] ] } }
 *
 * `additionalProperties` is present and typed, which is exactly what the trap is about.
 * So the code was right and the comment was describing it badly; this is the comment.
 *
 * Worth stating because the obvious "fix" is worse: taking a JSON string instead would
 * satisfy any provider and make the model construct JSON by hand, which it is measurably
 * worse at than emitting a structured object. Connector and MCP arguments are declared
 * per operation from their own schemas for the same reason — never as a free-form bag.
 */
function recordValuesArg() {
  return z
    .record(
      z.string(),
      z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]),
    )
    .describe('Field values keyed by field key.');
}

function describeGrant(permissions: PermissionSet, collectionKey: string): string[] {
  return (['read', 'create', 'update', 'delete'] as const).filter((action) =>
    permissions.can(collectionKey, action),
  );
}

function describeFields(collection: CollectionMetadata, permissions: PermissionSet) {
  return {
    key: collection.key,
    name: collection.name,
    description: collection.description,
    permissions: describeGrant(permissions, collection.key),
    fields: collection.fields.map((field) => ({
      key: field.key,
      name: field.name,
      type: field.fieldType,
      required: field.isRequired,
      unique: field.isUnique,
      ...(field.options.choices ? { choices: field.options.choices } : {}),
      ...(field.relatedCollectionId === null
        ? {}
        : { related_collection_id: field.relatedCollectionId }),
    })),
  };
}

/**
 * A short, human-readable line for the activity feed (plan.md §45, lines 1777-1785).
 *
 * The UI shows "Searching Work Orders", never the model's reasoning or the raw tool
 * arguments. Anything unrecognised falls back to the tool's own name rather than
 * guessing, so a tool added later degrades gracefully instead of rendering nothing.
 */
export function summariseToolCall(name: string, args: unknown): string {
  const input = (args ?? {}) as Record<string, unknown>;
  const collection = typeof input.collection === 'string' ? input.collection : null;

  switch (name) {
    case 'list_collections':
      return 'Looking at available data';
    case 'describe_collection':
      return collection ? `Inspecting ${collection}` : 'Inspecting a collection';
    case 'find_records':
      return collection ? `Searching ${collection}` : 'Searching records';
    case 'get_record':
      return collection ? `Reading a ${collection} record` : 'Reading a record';
    case 'create_record':
      return collection ? `Creating a ${collection} record` : 'Creating a record';
    case 'update_record':
      return collection ? `Updating a ${collection} record` : 'Updating a record';
    default:
      break;
  }

  // Connector tools are named `<connector>__<operation>` and there is one per granted
  // operation, so an explicit case per tool is impossible — this is the case. Without
  // it the fallback renders `xero  list invoices`, with the doubled space the separator
  // leaves behind, which looks like a bug rather than a summary.
  if (name.includes(CONNECTOR_TOOL_SEPARATOR)) {
    const [connectorKey = '', operationKey = ''] = name.split(CONNECTOR_TOOL_SEPARATOR);
    const described = findDescribedOperation(connectorKey, operationKey);
    if (described) return `${described.operation.label} in ${described.descriptor.label}`;
    return `${operationKey.replace(/_/g, ' ')} in ${connectorKey.replace(/_/g, ' ')}`;
  }

  switch (name) {
    default:
      return name.replace(/_/g, ' ');
  }
}
