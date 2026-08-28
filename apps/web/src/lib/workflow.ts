/**
 * The workflow definition, as the builder manipulates it.
 *
 * A hand-written mirror of `packages/workflows/src/definition.ts`, for the same reason
 * `lib/fields.ts` mirrors the field registry: `apps/web` is a pure HTTP client and never
 * imports a `@bmscore/*` package. The API validates every definition on the way in, so
 * the copy cannot grant anything — it only keeps the builder from composing a graph the
 * API would reject.
 *
 * Eight step types, four trigger types, nine condition operators. There is deliberately
 * no expression language: a value is a literal or a `{$ref}` path at an earlier step's
 * output, and nothing else. If that list changes over there, this is the second place to
 * change.
 */

export interface RefValue {
  $ref: string;
}

/** Matches `RefOrLiteralSchema`: a ref, or one of four literal shapes. */
export type RefOrLiteral = RefValue | string | number | boolean | null;

export function isRef(value: RefOrLiteral): value is RefValue {
  return typeof value === 'object' && value !== null && '$ref' in value;
}

export const CONDITION_OPERATORS = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'is_empty',
  'is_not_empty',
] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

export const CONDITION_OPERATOR_LABELS: Record<ConditionOperator, string> = {
  eq: 'equals',
  neq: 'does not equal',
  gt: 'is greater than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
  contains: 'contains',
  is_empty: 'is empty',
  is_not_empty: 'is not empty',
};

/** `is_empty` / `is_not_empty` compare against nothing. */
export function conditionTakesRight(op: ConditionOperator): boolean {
  return op !== 'is_empty' && op !== 'is_not_empty';
}

export interface Condition {
  left: RefOrLiteral;
  op: ConditionOperator;
  right?: RefOrLiteral;
}

export interface WorkflowFilter {
  field: string;
  operator: string;
  value?: string | number | boolean | null | string[];
}

export type StepValues = Record<string, RefOrLiteral>;

interface StepBase {
  id: string;
  next?: string | null;
}

export interface RecordFindStep extends StepBase {
  type: 'record.find';
  collection: string;
  filters: WorkflowFilter[];
  limit: number;
}
export interface RecordCreateStep extends StepBase {
  type: 'record.create';
  collection: string;
  values: StepValues;
}
export interface RecordUpdateStep extends StepBase {
  type: 'record.update';
  collection: string;
  record_id: RefOrLiteral;
  values: StepValues;
}
export interface AgentRunStep extends StepBase {
  type: 'agent.run';
  agent_key: string;
  message: RefOrLiteral;
}
export interface ConditionStep extends StepBase {
  type: 'condition';
  when: Condition;
  if_true?: string | null;
  if_false?: string | null;
}
export interface ApprovalRequestStep extends StepBase {
  type: 'approval.request';
  title: RefOrLiteral;
  description?: RefOrLiteral;
  on_approved?: string | null;
  on_rejected?: string | null;
}
export interface WaitRecordStep extends StepBase {
  type: 'wait.record';
  collection: string;
  record_id: RefOrLiteral;
  field: string;
  equals: RefOrLiteral;
}
export interface WorkflowStartStep extends StepBase {
  type: 'workflow.start';
  workflow_key: string;
  input?: StepValues;
}

export type WorkflowStep =
  | RecordFindStep
  | RecordCreateStep
  | RecordUpdateStep
  | AgentRunStep
  | ConditionStep
  | ApprovalRequestStep
  | WaitRecordStep
  | WorkflowStartStep;

export type StepType = WorkflowStep['type'];

export interface WorkflowDefinition {
  start?: string;
  steps: WorkflowStep[];
}

export const STEP_TYPES: readonly StepType[] = [
  'record.find',
  'record.create',
  'record.update',
  'agent.run',
  'condition',
  'approval.request',
  'wait.record',
  'workflow.start',
];

export const STEP_LABELS: Record<StepType, string> = {
  'record.find': 'Find records',
  'record.create': 'Create record',
  'record.update': 'Update record',
  'agent.run': 'Ask an agent',
  condition: 'Condition',
  'approval.request': 'Request approval',
  'wait.record': 'Wait for a record',
  'workflow.start': 'Start another automation',
};

export const STEP_HINTS: Record<StepType, string> = {
  'record.find': 'Reads matching records from a table.',
  'record.create': 'Adds a record to a table.',
  'record.update': 'Changes fields on one record.',
  'agent.run': 'Sends a message to an agent and keeps its reply.',
  condition: 'Splits the path on a comparison.',
  'approval.request': 'Pauses until somebody approves or rejects.',
  'wait.record': 'Pauses until a record’s field reaches a value.',
  'workflow.start': 'Starts another automation and carries on without waiting.',
};

/**
 * What kind of thing each step is.
 *
 * One mapping, read by three places that must agree: the node's accent colour, the label
 * above its name on the canvas, and the groups in the "add a step" menu. Three copies of
 * this would drift, and the drift would be silent — a step drawn orange and filed under
 * Data reads as a bug in the product rather than in the table.
 *
 * The categories are about *who or what does the work*, which is the question somebody
 * scanning a graph is actually asking: does this touch our records, call a model, branch,
 * or wait for a person? That is why `wait.record` is Logic and `approval.request` is
 * People — both pause the run, but only one of them is waiting for a human.
 */
export const STEP_CATEGORIES = ['data', 'ai', 'logic', 'people'] as const;
export type StepCategory = (typeof STEP_CATEGORIES)[number];

export const STEP_CATEGORY_LABELS: Record<StepCategory, string> = {
  data: 'Data',
  ai: 'AI',
  logic: 'Logic',
  people: 'People',
};

export const STEP_CATEGORY_OF: Record<StepType, StepCategory> = {
  'record.find': 'data',
  'record.create': 'data',
  'record.update': 'data',
  'agent.run': 'ai',
  condition: 'logic',
  'wait.record': 'logic',
  'workflow.start': 'logic',
  'approval.request': 'people',
};

/** The step types in one category, in the order `STEP_TYPES` lists them. */
export function stepTypesIn(category: StepCategory): StepType[] {
  return STEP_TYPES.filter((type) => STEP_CATEGORY_OF[type] === category);
}

/** The maximum the definition schema accepts. */
export const MAX_STEPS = 50;

// --- traversal -------------------------------------------------------------

/** The named outgoing edges a step can carry. */
export type EdgeKey = 'next' | 'if_true' | 'if_false' | 'on_approved' | 'on_rejected';

export interface Edge {
  key: EdgeKey;
  /** null on a plain `next`, which needs no label. */
  label: string | null;
  targetId: string | null;
}

export function outgoingEdges(step: WorkflowStep): Edge[] {
  if (step.type === 'condition') {
    return [
      { key: 'if_true', label: 'If true', targetId: step.if_true ?? null },
      { key: 'if_false', label: 'If false', targetId: step.if_false ?? null },
    ];
  }
  if (step.type === 'approval.request') {
    return [
      { key: 'on_approved', label: 'If approved', targetId: step.on_approved ?? null },
      { key: 'on_rejected', label: 'If rejected', targetId: step.on_rejected ?? null },
    ];
  }
  return [{ key: 'next', label: null, targetId: step.next ?? null }];
}

export function startStepId(definition: WorkflowDefinition): string | null {
  return definition.start ?? definition.steps[0]?.id ?? null;
}

export interface CanvasEdge extends Edge {
  /** The target's own chain, or null when it is drawn elsewhere. */
  chain: CanvasRow[] | null;
  /** True when the target already appeared above — drawn as a jump, not a copy. */
  isJump: boolean;
}

export interface CanvasRow {
  step: WorkflowStep;
  edges: CanvasEdge[];
}

/**
 * Arranges the graph for drawing.
 *
 * A linear run of steps becomes a flat list of rows so the canvas can stack them; a
 * branching step ends the run and each of its edges gets a chain of its own.
 *
 * `next` may point backwards — the definition schema checks that edges resolve, not that
 * the graph is acyclic — so every step is drawn once and a second arrival is rendered as
 * a jump. Without that, a loop would recurse until the stack gave out.
 *
 * Steps nothing points at come back as `orphans`. They are legal and they still execute
 * if something reaches them, but they are invisible on the canvas otherwise, and a step
 * the author cannot see is worse than one labelled unreachable.
 */
export function buildCanvas(definition: WorkflowDefinition): {
  chain: CanvasRow[];
  orphans: WorkflowStep[];
} {
  const byId = new Map(definition.steps.map((step) => [step.id, step]));
  const visited = new Set<string>();
  const chain = walk(startStepId(definition), byId, visited);
  const orphans = definition.steps.filter((step) => !visited.has(step.id));
  return { chain, orphans };
}

function walk(
  from: string | null,
  byId: Map<string, WorkflowStep>,
  visited: Set<string>,
): CanvasRow[] {
  const rows: CanvasRow[] = [];
  let current = from;

  while (current) {
    const step = byId.get(current);
    if (!step || visited.has(current)) break;
    visited.add(current);

    const edges = outgoingEdges(step);
    const linear = edges.length === 1 && edges[0]!.key === 'next';

    if (linear) {
      const target = edges[0]!.targetId;
      const jump = target !== null && visited.has(target);
      rows.push({ step, edges: [{ ...edges[0]!, chain: null, isJump: jump }] });
      // A target already drawn above is a loop back; stop rather than redraw it.
      current = jump ? null : target;
      continue;
    }

    rows.push({
      step,
      edges: edges.map((edge) => {
        const jump = edge.targetId !== null && visited.has(edge.targetId);
        return {
          ...edge,
          isJump: jump,
          chain: edge.targetId && !jump ? walk(edge.targetId, byId, visited) : null,
        };
      }),
    });
    current = null;
  }

  return rows;
}

// --- editing ---------------------------------------------------------------

/** `step_1`, `step_2`, … — the first shape that is free. */
export function nextStepId(steps: WorkflowStep[]): string {
  const taken = new Set(steps.map((step) => step.id));
  for (let n = 1; n <= MAX_STEPS + 1; n += 1) {
    const candidate = `step_${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `step_${Date.now()}`;
}

/** A step of the given type with every required field present but empty. */
export function newStep(type: StepType, id: string): WorkflowStep {
  switch (type) {
    case 'record.find':
      return { id, type, collection: '', filters: [], limit: 50, next: null };
    case 'record.create':
      return { id, type, collection: '', values: {}, next: null };
    case 'record.update':
      return { id, type, collection: '', record_id: '', values: {}, next: null };
    case 'agent.run':
      return { id, type, agent_key: '', message: '', next: null };
    case 'condition':
      return { id, type, when: { left: '', op: 'eq', right: '' }, if_true: null, if_false: null };
    case 'approval.request':
      return { id, type, title: '', on_approved: null, on_rejected: null };
    case 'wait.record':
      return { id, type, collection: '', record_id: '', field: '', equals: '', next: null };
    case 'workflow.start':
      return { id, type, workflow_key: '', input: {}, next: null };
  }
}

export function updateStep(
  definition: WorkflowDefinition,
  id: string,
  patch: Partial<WorkflowStep>,
): WorkflowDefinition {
  return {
    ...definition,
    steps: definition.steps.map((step) =>
      step.id === id ? ({ ...step, ...patch } as WorkflowStep) : step,
    ),
  };
}

function setEdge(step: WorkflowStep, key: EdgeKey, target: string | null): WorkflowStep {
  return { ...step, [key]: target } as WorkflowStep;
}

/**
 * Inserts a step onto one edge, keeping whatever that edge already pointed at.
 *
 * The new step takes over the edge and inherits its old target as its own `next`, so
 * adding a step in the middle of a chain splices it in rather than truncating the rest.
 */
export function insertOnEdge(
  definition: WorkflowDefinition,
  parentId: string | null,
  edgeKey: EdgeKey,
  step: WorkflowStep,
): WorkflowDefinition {
  // No parent means this is going in at the very top, on the trigger's own edge. The
  // new step becomes the start and inherits whatever used to be first — otherwise
  // inserting ahead of an existing chain would strand every step below it.
  if (!parentId) {
    const previousStart = startStepId(definition);
    const first: WorkflowStep =
      step.type === 'condition' || step.type === 'approval.request'
        ? step
        : ({ ...step, next: previousStart } as WorkflowStep);
    return { start: step.id, steps: [...definition.steps, first] };
  }

  const parent = definition.steps.find((candidate) => candidate.id === parentId);
  const inherited = parent
    ? (outgoingEdges(parent).find((edge) => edge.key === edgeKey)?.targetId ?? null)
    : null;

  const spliced: WorkflowStep =
    step.type === 'condition' || step.type === 'approval.request'
      ? step // a branching step has no single `next` to inherit into
      : ({ ...step, next: inherited ?? null } as WorkflowStep);

  return {
    ...definition,
    steps: [
      ...definition.steps.map((candidate) =>
        candidate.id === parentId ? setEdge(candidate, edgeKey, step.id) : candidate,
      ),
      spliced,
    ],
  };
}

/**
 * Removes a step and heals the graph around it.
 *
 * Anything pointing at the removed step is re-pointed at whatever it pointed at next, so
 * deleting from the middle of a chain closes the gap. A branching step has no single
 * successor to inherit, so its incoming edges are cleared instead — that leaves an
 * unfinished edge on the canvas, which is the honest outcome and one the author can see.
 */
export function removeStep(definition: WorkflowDefinition, id: string): WorkflowDefinition {
  const removed = definition.steps.find((step) => step.id === id);
  const successor =
    removed && removed.type !== 'condition' && removed.type !== 'approval.request'
      ? (removed.next ?? null)
      : null;

  const steps = definition.steps
    .filter((step) => step.id !== id)
    .map((step) => {
      let next = step;
      for (const edge of outgoingEdges(step)) {
        if (edge.targetId === id) next = setEdge(next, edge.key, successor);
      }
      return next;
    });

  const start = definition.start === id ? (successor ?? steps[0]?.id) : definition.start;
  return { ...(start ? { start } : {}), steps };
}

/**
 * Reads a definition off the API, which types it as `unknown`.
 *
 * A workflow with no saved version yet has no definition at all, and that is the normal
 * state of one just created — it comes back as null rather than as an error.
 */
export function parseDefinition(value: unknown): WorkflowDefinition | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as { start?: unknown; steps?: unknown };
  if (!Array.isArray(candidate.steps)) return null;
  return {
    ...(typeof candidate.start === 'string' ? { start: candidate.start } : {}),
    steps: candidate.steps as WorkflowStep[],
  };
}

/**
 * What the definition schema would refuse, checked before the round trip.
 *
 * The API re-validates and is the authority; this exists so the author sees "step_3 has
 * no table chosen" beside the step rather than a rejection after saving.
 */
export function definitionProblems(definition: WorkflowDefinition): string[] {
  const problems: string[] = [];
  if (definition.steps.length === 0) problems.push('Add at least one step.');
  if (definition.steps.length > MAX_STEPS) {
    problems.push(`An automation can hold at most ${MAX_STEPS} steps.`);
  }

  for (const step of definition.steps) {
    const label = `${STEP_LABELS[step.type]} (${step.id})`;
    switch (step.type) {
      case 'record.find':
      case 'record.create':
        if (!step.collection) problems.push(`${label} has no table chosen.`);
        break;
      case 'record.update':
      case 'wait.record':
        if (!step.collection) problems.push(`${label} has no table chosen.`);
        if (step.type === 'wait.record' && !step.field) {
          problems.push(`${label} has no field chosen.`);
        }
        break;
      case 'agent.run':
        if (!step.agent_key) problems.push(`${label} has no agent chosen.`);
        break;
      case 'workflow.start':
        if (!step.workflow_key) problems.push(`${label} has no automation chosen.`);
        break;
      default:
        break;
    }
  }

  return problems;
}
