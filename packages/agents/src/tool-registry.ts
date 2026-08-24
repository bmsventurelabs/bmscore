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
 * The workflow and approval tools in §28 (`startWorkflow`, `getWorkflowRun`,
 * `requestApproval`) are deliberately absent: `packages/workflows` is a Phase 4 stub,
 * and building them now would mean building Phase 4 early.
 */
import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import type { Logger } from '@bmscore/shared';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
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
import type { PermissionSet } from './permissions.js';

export interface ToolContext {
  runtime: TenantRuntime;
  permissions: PermissionSet;
  recordEngine: RecordEngine;
  metadata: MetadataCache;
  db: Queryable;
  /** Attributed to `core.audit_events` — actions land as the agent, not the user. */
  actor: Actor;
  requestId?: string;
  logger?: Logger;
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
  const { permissions, recordEngine, runtime } = context;
  const mutation = { actor: context.actor, requestId: context.requestId };

  const listCollections = tool(
    async () => {
      const readable = permissions.readableCollections();
      if (readable.length === 0) {
        return 'This agent has not been granted access to any collections.';
      }

      const all = await context.metadata.list(runtime, context.db);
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
      const meta = await context.metadata.get(runtime, context.db, collection);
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

      const page = await recordEngine.listRecords(runtime, collection, query);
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
      const record = await recordEngine.getRecord(runtime, collection, record_id);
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
      const record = await recordEngine.createRecord(runtime, collection, values, mutation);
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
        runtime,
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

  return [listCollections, describeCollection, findRecords, getRecord, createRecord, updateRecord];
}

/**
 * `RecordValuesSchema` is `z.record(...)`, which several providers reject as a tool
 * parameter because it has no declared properties. Restating it as an explicit
 * `additionalProperties` object keeps the same accepted shape while remaining valid
 * JSON Schema for tool calling.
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
      return name.replace(/_/g, ' ');
  }
}
