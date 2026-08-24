/**
 * The template catalog.
 *
 * Curated by the platform: this is a code-defined list, not a table, so a template is
 * reviewed and shipped the way any other change is. Tenant-authored templates are a
 * later step — when they arrive, this becomes the platform-supplied half of a larger
 * catalog rather than the whole of it.
 */
import { constructionTemplate } from './construction.js';
import { dispatchTemplate } from './dispatch.js';
import { maintenanceTemplate } from './maintenance.js';
import { TEMPLATE_KEYS, type TemplateCatalogEntry, type TemplateDefinition, type TemplateKey } from './types.js';

export * from './types.js';

const TEMPLATES: Record<TemplateKey, TemplateDefinition> = {
  maintenance: maintenanceTemplate,
  construction: constructionTemplate,
  dispatch: dispatchTemplate,
};

export function getTemplate(key: TemplateKey): TemplateDefinition {
  return TEMPLATES[key];
}

/** Summaries for the browse-and-install screen — no workflow definitions. */
export function listTemplates(): TemplateCatalogEntry[] {
  return TEMPLATE_KEYS.map((key) => {
    const template = TEMPLATES[key];
    return {
      key: template.key,
      name: template.name,
      description: template.description,
      collectionNames: template.collections.map((collection) => collection.name),
      agentName: template.agent.name,
      workflowName: template.workflow.name,
    };
  });
}
