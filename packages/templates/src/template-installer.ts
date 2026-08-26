/**
 * TemplateInstaller (plan.md §39, lines 1579-1596).
 *
 * Installs a starter template by calling the *same* services the UI calls — no bespoke
 * SQL, no industry-specific tables (line 1583-1585). That is not a stylistic preference:
 * it is what makes line 2547's "everything can then be edited" true by construction. An
 * installed collection is a `SchemaManager.createCollection` collection; an installed
 * agent is an `AgentService.createAgent` agent. There is no second kind.
 *
 * ## Repeatability
 *
 * Installation can genuinely be attempted twice — a retried ECS task, a double-clicked
 * button, an operator re-running a failed install. None of the underlying services are
 * upsert-shaped: `createCollection` and `addField` allocate a *fresh* key from
 * `uniqueKey(slugify(name), taken)`, so calling them twice yields `work_orders` and
 * `work_orders_2` rather than an error. `createWorkflow` and `createTrigger` would
 * likewise conflict or duplicate.
 *
 * So every step here is check-then-create against what the tenant already has, keyed on
 * the template's declared *names*. Re-installing a template converges on the same state
 * rather than doubling it, which is the property the caller's retry policy depends on.
 */
import { SchemaManager, boundQueryable, slugify } from '@bmscore/records';
import type {
  CollectionMetadata,
  MetadataCache,
  MutationContext,
  NewFieldInput,
} from '@bmscore/records';
import { AgentService, type ModelFactory } from '@bmscore/agents';
import {
  createTrigger,
  createWorkflow,
  listTriggers,
  listWorkflows,
  publishVersion,
  saveDraft,
  type WorkflowSummary,
} from '@bmscore/workflows';
import type { Logger } from '@bmscore/shared';
import type { TenantConnectionManager } from '@bmscore/tenant-db';
import type { WorkspaceScope } from '@bmscore/workspaces';
import { getTemplate } from './definitions/index.js';
import type {
  TemplateCollectionDef,
  TemplateDefinition,
  TemplateFieldDef,
  TemplateKey,
} from './definitions/types.js';

export interface TemplateInstallerOptions {
  connections: TenantConnectionManager;
  metadata: MetadataCache;
  /** Needed because `AgentService.createAgent` validates the model against the allowlist. */
  models: ModelFactory;
  logger?: Logger;
}

export interface InstalledCollection {
  name: string;
  key: string;
  /** False when an existing collection of the same name was reused. */
  created: boolean;
}

export interface TemplateInstallResult {
  templateKey: TemplateKey;
  collections: InstalledCollection[];
  agentKey: string;
  agentCreated: boolean;
  workflowKey: string;
  workflowCreated: boolean;
  /** True when this call published the workflow, false when it was already live. */
  workflowPublished: boolean;
}

export class TemplateInstaller {
  private readonly connections: TenantConnectionManager;
  private readonly schema: SchemaManager;
  private readonly agents: AgentService;
  private readonly logger?: Logger;

  constructor(options: TemplateInstallerOptions) {
    this.connections = options.connections;
    this.logger = options.logger;

    this.schema = new SchemaManager({
      connections: options.connections,
      metadata: options.metadata,
      logger: options.logger,
    });
    this.agents = new AgentService({
      connections: options.connections,
      metadata: options.metadata,
      models: options.models,
      logger: options.logger,
    });
  }

  async install(
    scope: WorkspaceScope,
    templateKey: TemplateKey,
    context: MutationContext,
  ): Promise<TemplateInstallResult> {
    const template = getTemplate(templateKey);
    const log = { tenant_id: scope.runtime.tenantId, template_key: templateKey };
    this.logger?.info('installing template', log);

    const collections = await this.installCollections(scope, template, context);
    const byName = new Map(collections.map((entry) => [entry.name, entry.metadata]));

    const agent = await this.installAgent(scope, template, byName, context);
    const workflow = await this.installWorkflow(scope, template, byName, agent.key, context);

    // Both of these must follow the workflow: the grant needs a `core.workflows` row to
    // reference, and publishing needs the grants already in place.
    await this.grantWorkflowStart(scope, template, agent.key, workflow.summary.key, context);
    await this.publishAgentIfNeeded(scope, agent.key, context);

    this.logger?.info('template installed', {
      ...log,
      agent_key: agent.key,
      workflow_key: workflow.summary.key,
    });

    return {
      templateKey,
      collections: collections.map(({ name, metadata, created }) => ({
        name,
        key: metadata.key,
        created,
      })),
      agentKey: agent.key,
      agentCreated: agent.created,
      workflowKey: workflow.summary.key,
      workflowCreated: workflow.created,
      workflowPublished: workflow.published,
    };
  }

  // -------------------------------------------------------------------------
  // Collections
  // -------------------------------------------------------------------------

  private async installCollections(
    scope: WorkspaceScope,
    template: TemplateDefinition,
    context: MutationContext,
  ): Promise<{ name: string; metadata: CollectionMetadata; created: boolean }[]> {
    const existing = await this.schema.listCollections(scope);

    // Nothing stops a tenant having two collections with the same display name — only
    // `key` is unique. Building the map naively would let whichever came last win,
    // making the choice depend on row order. Keeping the *first* match (the list is
    // ordered by id) means the oldest collection of that name is the one a template
    // adopts, which is both deterministic and the one a person would point at.
    const byName = new Map<string, CollectionMetadata>();
    for (const collection of existing) {
      if (!byName.has(collection.name)) byName.set(collection.name, collection);
    }

    const installed: { name: string; metadata: CollectionMetadata; created: boolean }[] = [];
    /** Display name → generated key, for resolving this template's own relationships. */
    const keys = new Map<string, string>();

    for (const definition of template.collections) {
      const found = byName.get(definition.name);

      let metadata: CollectionMetadata;
      let created: boolean;

      if (found) {
        metadata = await this.reconcileFields(scope, found, definition, keys, context);
        created = false;
      } else {
        metadata = await this.schema.createCollection(
          scope,
          {
            name: definition.name,
            description: definition.description ?? null,
            fields: definition.fields.map((field) => toNewField(field, keys)),
          },
          context,
        );
        created = true;
      }

      keys.set(definition.name, metadata.key);
      await this.schema.createDefaultView(scope, metadata.key, context);
      installed.push({ name: definition.name, metadata, created });
    }

    return installed;
  }

  /**
   * Brings an existing collection up to the template's field list.
   *
   * Only ever adds. A field the tenant has since removed is restored; a field they added
   * themselves is left alone. Nothing here deletes or retypes anything a tenant is
   * already storing data in.
   */
  private async reconcileFields(
    scope: WorkspaceScope,
    collection: CollectionMetadata,
    definition: TemplateCollectionDef,
    keys: Map<string, string>,
    context: MutationContext,
  ): Promise<CollectionMetadata> {
    const present = new Set(collection.fields.map((field) => field.name));
    const missing = definition.fields.filter((field) => !present.has(field.name));
    if (missing.length === 0) return collection;

    for (const field of missing) {
      await this.schema.addField(scope, collection.key, toNewField(field, keys), context);
    }

    return this.schema.getCollection(scope, collection.key);
  }

  // -------------------------------------------------------------------------
  // Agent
  // -------------------------------------------------------------------------

  private async installAgent(
    scope: WorkspaceScope,
    template: TemplateDefinition,
    collections: Map<string, CollectionMetadata>,
    context: MutationContext,
  ): Promise<{ key: string; created: boolean }> {
    const existing = await this.agents.listAgents(scope);
    const found = existing.find((agent) => agent.name === template.agent.name);

    let key: string;
    let created: boolean;

    if (found) {
      key = found.key;
      created = false;
    } else {
      const detail = await this.agents.createAgent(
        scope,
        {
          name: template.agent.name,
          description: template.agent.description ?? null,
          instructions: template.agent.instructions,
          // No model: `ModelFactory` resolves the deployment's configured default, so a
          // template never pins a model slug (plan.md line 983).
          model: null,
          config: { memoryEnabled: true, canRequestApproval: true },
        },
        context,
      );
      key = detail.key;
      created = true;
    }

    // Wholesale replacement, so this is safely repeatable and always ends at exactly
    // the grants the template declares.
    await this.agents.setPermissions(
      scope,
      key,
      {
        grants: template.agent.grants.map((grant) => ({
          collection: requireKey(collections, grant.collectionName).key,
          read: grant.read ?? false,
          create: grant.create ?? false,
          update: grant.update ?? false,
          delete: grant.delete ?? false,
        })),
      },
      context,
    );

    return { key, created };
  }

  private async grantWorkflowStart(
    scope: WorkspaceScope,
    template: TemplateDefinition,
    agentKey: string,
    workflowKey: string,
    context: MutationContext,
  ): Promise<void> {
    if (!template.agent.canStartWorkflow) return;
    await this.agents.setWorkflowPermissions(
      scope,
      agentKey,
      { grants: [{ workflow: workflowKey, start: true }] },
      context,
    );
  }

  /**
   * Publishing is skipped once the agent is live.
   *
   * `publishAgent` requires an *unpublished* draft and throws `ConflictError` without
   * one, so a second install would fail here rather than converge — which is exactly
   * what this guard is for.
   */
  private async publishAgentIfNeeded(
    scope: WorkspaceScope,
    agentKey: string,
    context: MutationContext,
  ): Promise<void> {
    const detail = await this.agents.getAgent(scope, agentKey);
    if (detail.status === 'published') return;
    await this.agents.publishAgent(scope, agentKey, context);
  }

  // -------------------------------------------------------------------------
  // Workflow
  // -------------------------------------------------------------------------

  private async installWorkflow(
    scope: WorkspaceScope,
    template: TemplateDefinition,
    collections: Map<string, CollectionMetadata>,
    agentKey: string,
    context: MutationContext,
  ): Promise<{ summary: WorkflowSummary; created: boolean; published: boolean }> {
    const db = boundQueryable(this.connections, scope.runtime);
    const key = slugify(template.workflow.name) || `template_${template.key}`;

    const existing = await listWorkflows(db, scope.workspaceId);
    const found = existing.find((workflow) => workflow.key === key);

    const summary =
      found ??
      (await createWorkflow(db, scope.workspaceId, {
        key,
        name: template.workflow.name,
        description: template.workflow.description ?? null,
      }));

    // An already-published workflow is left exactly as it is. Re-saving would create a
    // second version and silently discard whatever the tenant had edited.
    let published = false;
    if (summary.currentVersion === null) {
      const definition = template.workflow.buildDefinition({
        collectionKey: (name) => requireKey(collections, name).key,
        fieldKey: (collectionName, fieldName) =>
          requireFieldKey(collections, collectionName, fieldName),
        agentKey,
      });

      const version = await saveDraft(db, summary.id, definition, context.actor.id);
      // Validated like any other publish. The installer created these collections a
      // moment ago, so this is a genuine check of the template rather than a formality.
      await publishVersion(db, summary.id, version.version, scope);
      published = true;
    }

    const triggerCollection = requireKey(collections, template.workflow.triggerCollectionName);
    const triggers = await listTriggers(db, summary.id);
    const alreadyTriggered = triggers.some(
      (trigger) =>
        trigger.triggerType === 'record.created' &&
        trigger.config.collection === triggerCollection.key,
    );

    if (!alreadyTriggered) {
      await createTrigger(db, {
        workflowId: summary.id,
        triggerType: 'record.created',
        config: { collection: triggerCollection.key },
        isEnabled: true,
      });
    }

    return { summary, created: found === undefined, published };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toNewField(field: TemplateFieldDef, keys: Map<string, string>): NewFieldInput {
  const related = field.relatedCollectionName;
  if (field.type === 'relationship' && !related) {
    throw new Error(`Template field "${field.name}" is a relationship with no target.`);
  }

  return {
    name: field.name,
    type: field.type,
    required: field.required ?? false,
    unique: field.unique ?? false,
    options: field.options ?? {},
    ...(related ? { relatedCollection: resolveRelated(keys, related, field.name) } : {}),
  };
}

/**
 * A relationship target must have been created already — templates list their spokes
 * before the hub for exactly this reason. Failing loudly here beats letting
 * `SchemaManager` reject a key that was never going to resolve.
 */
function resolveRelated(keys: Map<string, string>, target: string, fieldName: string): string {
  const key = keys.get(target);
  if (!key) {
    throw new Error(
      `Template field "${fieldName}" points at "${target}", which is not created yet. ` +
        `List "${target}" before the collection that links to it.`,
    );
  }
  return key;
}

function requireKey(collections: Map<string, CollectionMetadata>, name: string): CollectionMetadata {
  const found = collections.get(name);
  if (!found) throw new Error(`Template references unknown collection "${name}".`);
  return found;
}

function requireFieldKey(
  collections: Map<string, CollectionMetadata>,
  collectionName: string,
  fieldName: string,
): string {
  const collection = requireKey(collections, collectionName);
  const field = collection.fields.find((candidate) => candidate.name === fieldName);
  if (!field) {
    throw new Error(`Template references unknown field "${collectionName}.${fieldName}".`);
  }
  return field.key;
}
