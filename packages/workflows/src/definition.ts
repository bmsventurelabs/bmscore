/**
 * The workflow definition format (plan.md §30 lines 1281-1300, §31 lines 1302-1332).
 *
 * We own this format; LangGraph executes it (line 1287). Users never edit it as raw JSON
 * (line 1299) — the builder UI writes it — but it is stored in
 * `core.workflow_versions.definition` and validated here on the way in and on the way
 * out, because a definition that was valid when it was saved can be loaded by a newer
 * build that no longer accepts it.
 *
 * The step list is exactly §31's, and deliberately nothing more. Line 1327 forbids raw
 * SQL, JavaScript, shell and arbitrary code as step types; there is no interpreter
 * anywhere in this package, so that prohibition holds by construction rather than by
 * review.
 */
import { z } from 'zod';
import { FilterSchema } from '@bmscore/records';

/**
 * A value that is either a literal or a pointer at an earlier step's output.
 *
 * `{ $ref: "step_1.records.0.id" }` is a path lookup and nothing else — no arithmetic,
 * no function calls, no template language. That is a deliberate ceiling: the moment this
 * grows an expression grammar it becomes the "user JavaScript" §55 line 2123 excludes,
 * and it becomes something we have to sandbox.
 */
export const RefSchema = z.object({ $ref: z.string().min(1).max(200) });

export const RefOrLiteralSchema = z.union([
  RefSchema,
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type RefOrLiteral = z.infer<typeof RefOrLiteralSchema>;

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

export const ConditionSchema = z.object({
  left: RefOrLiteralSchema,
  op: z.enum(CONDITION_OPERATORS),
  right: RefOrLiteralSchema.optional(),
});
export type Condition = z.infer<typeof ConditionSchema>;

/**
 * Step ids are author-supplied but become LangGraph node names.
 *
 * Required to start with a letter, which is what keeps an author from naming a step
 * `__start__` or `__end__` and colliding with LangGraph's own reserved nodes.
 */
const StepIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z][a-z0-9_]*$/,
    'step ids must start with a letter and contain only lowercase letters, digits and underscores',
  );

const base = {
  id: StepIdSchema,
  /** Next step, or absent to end the workflow here. */
  next: StepIdSchema.nullish(),
};

const ValuesSchema = z.record(z.string().min(1), RefOrLiteralSchema);

export const WorkflowStepSchema = z.discriminatedUnion('type', [
  z.object({
    ...base,
    type: z.literal('record.find'),
    collection: z.string().min(1),
    filters: z.array(FilterSchema).max(25).default([]),
    limit: z.number().int().min(1).max(200).default(50),
  }),
  z.object({
    ...base,
    type: z.literal('record.create'),
    collection: z.string().min(1),
    values: ValuesSchema,
  }),
  z.object({
    ...base,
    type: z.literal('record.update'),
    collection: z.string().min(1),
    record_id: RefOrLiteralSchema,
    values: ValuesSchema,
  }),
  z.object({
    ...base,
    type: z.literal('agent.run'),
    agent_key: z.string().min(1),
    message: RefOrLiteralSchema,
  }),
  z.object({
    ...base,
    type: z.literal('condition'),
    when: ConditionSchema,
    if_true: StepIdSchema.nullish(),
    if_false: StepIdSchema.nullish(),
  }),
  z.object({
    ...base,
    type: z.literal('approval.request'),
    title: RefOrLiteralSchema,
    description: RefOrLiteralSchema.optional(),
    on_approved: StepIdSchema.nullish(),
    on_rejected: StepIdSchema.nullish(),
  }),
  z.object({
    ...base,
    type: z.literal('wait.record'),
    collection: z.string().min(1),
    record_id: RefOrLiteralSchema,
    field: z.string().min(1),
    equals: RefOrLiteralSchema,
  }),
  z.object({
    ...base,
    type: z.literal('workflow.start'),
    workflow_key: z.string().min(1),
    input: ValuesSchema.optional(),
  }),
]);

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
export type WorkflowStepType = WorkflowStep['type'];

export const WorkflowDefinitionSchema = z
  .object({
    /** Where execution begins. Defaults to the first step in the list. */
    start: StepIdSchema.optional(),
    steps: z.array(WorkflowStepSchema).min(1).max(50),
  })
  .superRefine((definition, ctx) => {
    const ids = new Set<string>();
    for (const step of definition.steps) {
      if (ids.has(step.id)) {
        ctx.addIssue({ code: 'custom', message: `duplicate step id: "${step.id}"` });
      }
      ids.add(step.id);
    }

    // Every named target must exist. A dangling edge would compile into a LangGraph
    // node name that is never registered, and fail at run time inside a tenant's
    // workflow rather than here, where the author can still see it.
    const check = (target: string | null | undefined, where: string) => {
      if (target && !ids.has(target)) {
        ctx.addIssue({ code: 'custom', message: `${where} points at unknown step "${target}"` });
      }
    };

    for (const step of definition.steps) {
      check(step.next, `step "${step.id}".next`);
      if (step.type === 'condition') {
        check(step.if_true, `step "${step.id}".if_true`);
        check(step.if_false, `step "${step.id}".if_false`);
      }
      if (step.type === 'approval.request') {
        check(step.on_approved, `step "${step.id}".on_approved`);
        check(step.on_rejected, `step "${step.id}".on_rejected`);
      }
    }

    if (definition.start) check(definition.start, 'start');
  });

export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

/** The step execution begins at. */
export function startStepId(definition: WorkflowDefinition): string {
  const first = definition.start ?? definition.steps[0]?.id;
  if (!first) throw new Error('workflow definition has no steps');
  return first;
}

export const WORKFLOW_TRIGGER_TYPES = [
  'manual',
  'record.created',
  'record.updated',
  'schedule',
] as const;
export type WorkflowTriggerType = (typeof WORKFLOW_TRIGGER_TYPES)[number];

/**
 * Trigger configuration (plan.md §32 lines 1334-1364).
 *
 * `collection` scopes a record trigger; `fields` narrows it further to mutations that
 * touched at least one of the named fields, which is what stops a "when Status changes"
 * automation from firing on every unrelated edit.
 */
export const TriggerConfigSchema = z.object({
  collection: z.string().min(1).optional(),
  fields: z.array(z.string().min(1)).max(25).optional(),
  /** EventBridge Scheduler expression, e.g. `rate(1 day)` or `cron(0 6 * * ? *)`. */
  schedule_expression: z.string().min(1).max(256).optional(),
  timezone: z.string().min(1).max(64).optional(),
});
export type TriggerConfig = z.infer<typeof TriggerConfigSchema>;
