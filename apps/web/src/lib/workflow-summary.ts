/**
 * What one step should say on the canvas.
 *
 * ## Why this is not a string
 *
 * The canvas used to render `STEP_LABELS[step.type]` and a one-line summary that was
 * whatever raw identifier the step held — a node for an agent step read
 *
 *     Ask an agent
 *     maintenance_coordinator
 *
 * which is the definition's storage format shown to a person. A key is what the graph is
 * *made of*; a name is what the workflow is *about*. The builder already has the tables,
 * agents and automations in hand — `BuilderContext` exists for the properties panel — so
 * resolving one to the other costs nothing and is the difference between a graph you can
 * read at a glance and one you have to open node by node.
 *
 * ## Why it returns parts rather than a formatted line
 *
 * The node draws them in three registers: a small category label, the action in the
 * node's own voice, and the subject underneath. A single string would force the node to
 * split it again, and would stop `missing` being renderable as a *state* — the thing that
 * turns "no table chosen" from grey text into a node the eye finds.
 */
import {
  STEP_CATEGORY_OF,
  STEP_LABELS,
  CONDITION_OPERATOR_LABELS,
  isRef,
  type StepCategory,
  type WorkflowStep,
} from './workflow';

export interface StepDescription {
  category: StepCategory;
  /** What the step does, in the product's words. "Ask an agent". */
  action: string;
  /** What it does it *to*, resolved to a name where one exists. `null` when not yet set. */
  subject: string | null;
  /**
   * What the step still needs, or `null` when it is ready.
   *
   * Deliberately the same sentence the definition validator produces, so a node and the
   * "needs attention" banner never disagree about whether a step is finished.
   */
  missing: string | null;
}

/** The three lookups a step can need. Names, not keys. */
export interface StepNames {
  collections: { key: string; name: string }[];
  agents: { key: string; name: string }[];
  workflows: { key: string; name: string }[];
}

const nameIn = (list: { key: string; name: string }[], key: string | undefined): string | null =>
  key ? (list.find((entry) => entry.key === key)?.name ?? key) : null;

/**
 * A literal, or `null` when the value is a reference to an earlier step.
 *
 * A `{$ref}` is a real answer — the step *is* configured — but its path is a machine
 * address, so the node says where the value comes from rather than pretending to know it.
 */
function literal(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (isRef(value as never)) return 'from an earlier step';
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

export function describeStep(step: WorkflowStep, names: StepNames): StepDescription {
  const base = { category: STEP_CATEGORY_OF[step.type], action: STEP_LABELS[step.type] };

  switch (step.type) {
    case 'record.find':
    case 'record.create':
    case 'record.update':
      return {
        ...base,
        subject: nameIn(names.collections, step.collection),
        missing: step.collection ? null : 'No table chosen',
      };

    case 'agent.run':
      return {
        ...base,
        subject: nameIn(names.agents, step.agent_key),
        missing: step.agent_key ? null : 'No agent chosen',
      };

    case 'workflow.start':
      return {
        ...base,
        subject: nameIn(names.workflows, step.workflow_key),
        missing: step.workflow_key ? null : 'No automation chosen',
      };

    case 'condition':
      return {
        ...base,
        subject: CONDITION_OPERATOR_LABELS[step.when.op] ?? step.when.op,
        missing: null,
      };

    case 'approval.request': {
      const title = literal(step.title);
      return { ...base, subject: title, missing: title ? null : 'Needs a title' };
    }

    case 'wait.record': {
      const collection = nameIn(names.collections, step.collection);
      if (!step.collection) return { ...base, subject: null, missing: 'No table chosen' };
      if (!step.field) return { ...base, subject: collection, missing: 'No field chosen' };
      return { ...base, subject: `${collection} · ${step.field}`, missing: null };
    }
  }
}
