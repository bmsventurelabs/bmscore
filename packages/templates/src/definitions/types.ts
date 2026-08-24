/**
 * The shape of a starter template (plan.md §39, lines 1579-1596).
 *
 * A template is *data*, not code: a list of collections, an agent and a workflow, all
 * expressed in the same vocabulary a user would use in the UI. Line 1581 is the rule
 * this file exists to enforce — "templates use the same dynamic APIs customers use" —
 * so nothing here names a physical table, a column, or an industry-specific backend
 * concept. `TemplateInstaller` turns these into ordinary `SchemaManager`/`AgentService`
 * calls, which is what makes an installed collection indistinguishable from a
 * hand-made one, and therefore fully editable afterwards (line 2547).
 */
import type { FieldOptions, FieldType } from '@bmscore/records';
import type { WorkflowDefinition } from '@bmscore/workflows';

export const TEMPLATE_KEYS = ['maintenance', 'construction', 'dispatch'] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

export function isTemplateKey(value: string): value is TemplateKey {
  return (TEMPLATE_KEYS as readonly string[]).includes(value);
}

export interface TemplateFieldDef {
  name: string;
  type: FieldType;
  required?: boolean;
  unique?: boolean;
  options?: FieldOptions;
  /**
   * Target collection, named the way a template author thinks of it — by display name,
   * not by the generated key, which does not exist until installation runs.
   */
  relatedCollectionName?: string;
}

export interface TemplateCollectionDef {
  name: string;
  description?: string;
  fields: TemplateFieldDef[];
}

export interface TemplateAgentGrantDef {
  collectionName: string;
  read?: boolean;
  create?: boolean;
  update?: boolean;
  delete?: boolean;
}

export interface TemplateAgentDef {
  name: string;
  description?: string;
  instructions: string;
  grants: TemplateAgentGrantDef[];
  /**
   * Whether the agent may start the template's own workflow. Granted through
   * `core.agent_workflow_permissions` rather than the collection grants, because a
   * workflow writes wherever its steps reach (plan.md Appendix D4.1).
   */
  canStartWorkflow?: boolean;
}

/**
 * Keys resolved during installation, handed to `buildDefinition` so a template can
 * reference collections and agents whose keys are only decided at install time.
 */
export interface TemplateKeyResolver {
  collectionKey(name: string): string;
  fieldKey(collectionName: string, fieldName: string): string;
  agentKey: string;
}

export interface TemplateWorkflowDef {
  name: string;
  description?: string;
  /** The collection whose `record.created` events start this workflow. */
  triggerCollectionName: string;
  buildDefinition: (keys: TemplateKeyResolver) => WorkflowDefinition;
}

export interface TemplateDefinition {
  key: TemplateKey;
  name: string;
  description: string;
  /**
   * Creation order matters. `SchemaManager.createCollection` resolves a relationship
   * against collections that already exist plus the one being created, so every
   * `relatedCollectionName` must name a collection earlier in this list (or itself).
   * All three MVP templates are flat hub-and-spoke shapes, so listing the spokes first
   * is sufficient — no second pass, no forward references.
   */
  collections: TemplateCollectionDef[];
  agent: TemplateAgentDef;
  workflow: TemplateWorkflowDef;
}

/** What the catalog exposes to the browse-and-install UI, without the full definition. */
export interface TemplateCatalogEntry {
  key: TemplateKey;
  name: string;
  description: string;
  collectionNames: string[];
  agentName: string;
  workflowName: string;
}
