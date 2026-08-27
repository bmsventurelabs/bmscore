'use client';

import { Badge, Button, Field, Flex, Input, NativeSelect, Stack, Text } from '@chakra-ui/react';
import { LuPlus, LuTrash2, LuX } from 'react-icons/lu';
import { operatorLabel, operatorTakesValue, operatorsFor } from '@/lib/fields';
import type { AgentSummaryView, CollectionView, WorkflowSummaryView } from '@/lib/server/api';
import {
  CONDITION_OPERATORS,
  CONDITION_OPERATOR_LABELS,
  STEP_HINTS,
  STEP_LABELS,
  conditionTakesRight,
  type ConditionOperator,
  type WorkflowFilter,
  type WorkflowStep,
} from '@/lib/workflow';
import { ValueInput, ValuesEditor } from './value-input';

export interface BuilderContext {
  collections: CollectionView[];
  agents: AgentSummaryView[];
  workflows: WorkflowSummaryView[];
}

interface PropertiesPanelProps {
  step: WorkflowStep;
  context: BuilderContext;
  onChange: (patch: Partial<WorkflowStep>) => void;
  onDelete: () => void;
}

/**
 * The configuration for one node.
 *
 * Every field here comes from that step variant's own schema — nothing is offered that
 * the definition format has no place for. The step id is shown but not editable: it is
 * what every edge in the graph points at, and renaming it would silently orphan them.
 */
export function PropertiesPanel({ step, context, onChange, onDelete }: PropertiesPanelProps) {
  return (
    <Stack gap={5} p={4}>
      <Stack gap={1}>
        <Flex align="center" justify="space-between" gap={2}>
          <Text fontSize="sm" fontWeight="semibold">
            {STEP_LABELS[step.type]}
          </Text>
          <Badge size="sm" variant="subtle" fontFamily="mono">
            {step.id}
          </Badge>
        </Flex>
        <Text fontSize="xs" color="fg.muted">
          {STEP_HINTS[step.type]}
        </Text>
      </Stack>

      <StepFields step={step} context={context} onChange={onChange} />

      <Button
        size="xs"
        variant="outline"
        colorPalette="red"
        alignSelf="flex-start"
        onClick={onDelete}
      >
        <LuTrash2 /> Delete step
      </Button>
    </Stack>
  );
}

function CollectionSelect({
  value,
  collections,
  onChange,
  label = 'Table',
}: {
  value: string;
  collections: CollectionView[];
  onChange: (key: string) => void;
  label?: string;
}) {
  return (
    <Field.Root required>
      <Field.Label>
        {label} <Field.RequiredIndicator />
      </Field.Label>
      <NativeSelect.Root size="sm">
        <NativeSelect.Field value={value} onChange={(event) => onChange(event.target.value)}>
          <option value="">Choose a table…</option>
          {collections.map((collection) => (
            <option key={collection.key} value={collection.key}>
              {collection.name}
            </option>
          ))}
        </NativeSelect.Field>
        <NativeSelect.Indicator />
      </NativeSelect.Root>
    </Field.Root>
  );
}

function StepFields({
  step,
  context,
  onChange,
}: {
  step: WorkflowStep;
  context: BuilderContext;
  onChange: (patch: Partial<WorkflowStep>) => void;
}) {
  const { collections, agents, workflows } = context;

  switch (step.type) {
    case 'record.find': {
      const collection = collections.find((candidate) => candidate.key === step.collection);
      return (
        <Stack gap={4}>
          <CollectionSelect
            value={step.collection}
            collections={collections}
            onChange={(key) => onChange({ collection: key, filters: [] } as Partial<WorkflowStep>)}
          />
          <Field.Root>
            <Field.Label>Filters</Field.Label>
            <FiltersEditor
              filters={step.filters}
              collection={collection}
              onChange={(filters) => onChange({ filters } as Partial<WorkflowStep>)}
            />
          </Field.Root>
          <Field.Root>
            <Field.Label>Limit</Field.Label>
            <Input
              size="sm"
              type="number"
              min={1}
              max={200}
              value={String(step.limit)}
              onChange={(event) =>
                onChange({
                  limit: Math.min(200, Math.max(1, Number(event.target.value) || 1)),
                } as Partial<WorkflowStep>)
              }
            />
            <Field.HelperText>At most 200 records per step.</Field.HelperText>
          </Field.Root>
        </Stack>
      );
    }

    case 'record.create': {
      const collection = collections.find((candidate) => candidate.key === step.collection);
      return (
        <Stack gap={4}>
          <CollectionSelect
            value={step.collection}
            collections={collections}
            onChange={(key) => onChange({ collection: key, values: {} } as Partial<WorkflowStep>)}
          />
          <Field.Root>
            <Field.Label>Values</Field.Label>
            <ValuesEditor
              values={step.values}
              keyOptions={writableFields(collection)}
              onChange={(values) => onChange({ values } as Partial<WorkflowStep>)}
            />
          </Field.Root>
        </Stack>
      );
    }

    case 'record.update': {
      const collection = collections.find((candidate) => candidate.key === step.collection);
      return (
        <Stack gap={4}>
          <CollectionSelect
            value={step.collection}
            collections={collections}
            onChange={(key) => onChange({ collection: key, values: {} } as Partial<WorkflowStep>)}
          />
          <Field.Root required>
            <Field.Label>
              Record <Field.RequiredIndicator />
            </Field.Label>
            <ValueInput
              value={step.record_id}
              placeholder="Record id"
              onChange={(record_id) => onChange({ record_id } as Partial<WorkflowStep>)}
            />
            <Field.HelperText>
              Usually a reference, such as <code>trigger.record_id</code>.
            </Field.HelperText>
          </Field.Root>
          <Field.Root>
            <Field.Label>Values</Field.Label>
            <ValuesEditor
              values={step.values}
              keyOptions={writableFields(collection)}
              onChange={(values) => onChange({ values } as Partial<WorkflowStep>)}
            />
          </Field.Root>
        </Stack>
      );
    }

    case 'agent.run':
      return (
        <Stack gap={4}>
          <Field.Root required>
            <Field.Label>
              Agent <Field.RequiredIndicator />
            </Field.Label>
            <NativeSelect.Root size="sm">
              <NativeSelect.Field
                value={step.agent_key}
                onChange={(event) =>
                  onChange({ agent_key: event.target.value } as Partial<WorkflowStep>)
                }
              >
                <option value="">Choose an agent…</option>
                {agents.map((agent) => (
                  <option key={agent.key} value={agent.key}>
                    {agent.name}
                    {agent.status === 'published' ? '' : ` (${agent.status})`}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
            <Field.HelperText>
              Only a published agent runs; publishing the automation checks this.
            </Field.HelperText>
          </Field.Root>
          <Field.Root required>
            <Field.Label>
              Message <Field.RequiredIndicator />
            </Field.Label>
            <ValueInput
              value={step.message}
              placeholder="What should the agent do?"
              onChange={(message) => onChange({ message } as Partial<WorkflowStep>)}
            />
          </Field.Root>
        </Stack>
      );

    case 'condition':
      return (
        <Stack gap={4}>
          <Field.Root>
            <Field.Label>Left</Field.Label>
            <ValueInput
              value={step.when.left}
              onChange={(left) =>
                onChange({ when: { ...step.when, left } } as Partial<WorkflowStep>)
              }
            />
          </Field.Root>
          <Field.Root>
            <Field.Label>Comparison</Field.Label>
            <NativeSelect.Root size="sm">
              <NativeSelect.Field
                value={step.when.op}
                onChange={(event) =>
                  onChange({
                    when: { ...step.when, op: event.target.value as ConditionOperator },
                  } as Partial<WorkflowStep>)
                }
              >
                {CONDITION_OPERATORS.map((operator) => (
                  <option key={operator} value={operator}>
                    {CONDITION_OPERATOR_LABELS[operator]}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
          </Field.Root>
          {conditionTakesRight(step.when.op) ? (
            <Field.Root>
              <Field.Label>Right</Field.Label>
              <ValueInput
                value={step.when.right ?? ''}
                onChange={(right) =>
                  onChange({ when: { ...step.when, right } } as Partial<WorkflowStep>)
                }
              />
            </Field.Root>
          ) : null}
          <Text fontSize="xs" color="fg.muted">
            The two outgoing paths are wired on the canvas.
          </Text>
        </Stack>
      );

    case 'approval.request':
      return (
        <Stack gap={4}>
          <Field.Root required>
            <Field.Label>
              Title <Field.RequiredIndicator />
            </Field.Label>
            <ValueInput
              value={step.title}
              placeholder="What is being approved?"
              onChange={(title) => onChange({ title } as Partial<WorkflowStep>)}
            />
          </Field.Root>
          <Field.Root>
            <Field.Label>Description</Field.Label>
            <ValueInput
              value={step.description ?? ''}
              onChange={(description) => onChange({ description } as Partial<WorkflowStep>)}
            />
          </Field.Root>
          <Text fontSize="xs" color="fg.muted">
            The run pauses here and appears under Approvals until somebody decides.
          </Text>
        </Stack>
      );

    case 'wait.record': {
      const collection = collections.find((candidate) => candidate.key === step.collection);
      return (
        <Stack gap={4}>
          <CollectionSelect
            value={step.collection}
            collections={collections}
            onChange={(key) => onChange({ collection: key, field: '' } as Partial<WorkflowStep>)}
          />
          <Field.Root required>
            <Field.Label>
              Record <Field.RequiredIndicator />
            </Field.Label>
            <ValueInput
              value={step.record_id}
              onChange={(record_id) => onChange({ record_id } as Partial<WorkflowStep>)}
            />
          </Field.Root>
          <Field.Root required>
            <Field.Label>
              Field <Field.RequiredIndicator />
            </Field.Label>
            <NativeSelect.Root size="sm" disabled={!collection}>
              <NativeSelect.Field
                value={step.field}
                onChange={(event) =>
                  onChange({ field: event.target.value } as Partial<WorkflowStep>)
                }
              >
                <option value="">Choose a field…</option>
                {(collection?.fields ?? []).map((field) => (
                  <option key={field.key} value={field.key}>
                    {field.name}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
          </Field.Root>
          <Field.Root>
            <Field.Label>Waits until it equals</Field.Label>
            <ValueInput
              value={step.equals}
              onChange={(equals) => onChange({ equals } as Partial<WorkflowStep>)}
            />
          </Field.Root>
        </Stack>
      );
    }

    case 'workflow.start':
      return (
        <Stack gap={4}>
          <Field.Root required>
            <Field.Label>
              Automation <Field.RequiredIndicator />
            </Field.Label>
            <NativeSelect.Root size="sm">
              <NativeSelect.Field
                value={step.workflow_key}
                onChange={(event) =>
                  onChange({ workflow_key: event.target.value } as Partial<WorkflowStep>)
                }
              >
                <option value="">Choose an automation…</option>
                {workflows.map((workflow) => (
                  <option key={workflow.key} value={workflow.key}>
                    {workflow.name}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
          </Field.Root>
          <Field.Root>
            <Field.Label>Input</Field.Label>
            <ValuesEditor
              values={step.input ?? {}}
              keyLabel="Key"
              onChange={(input) => onChange({ input } as Partial<WorkflowStep>)}
            />
          </Field.Root>
          <Text fontSize="xs" color="fg.muted">
            The child run starts and this automation carries straight on — it does not wait for the
            result.
          </Text>
        </Stack>
      );
  }
}

/** Attachments cannot be written by a record step, so they are not offered as keys. */
function writableFields(collection: CollectionView | undefined) {
  return (collection?.fields ?? [])
    .filter((field) => field.type !== 'file')
    .map((field) => ({ key: field.key, name: field.name }));
}

/**
 * Filters on a `record.find`.
 *
 * These are the records package's own `FilterSchema`, so the operators narrow by field
 * type exactly as they do in the Data section — and, as there, the value is a literal.
 * A filter cannot hold a `{$ref}`: the schema has no place for one, so a search cannot
 * be narrowed by an earlier step's output.
 */
function FiltersEditor({
  filters,
  collection,
  onChange,
}: {
  filters: WorkflowFilter[];
  collection: CollectionView | undefined;
  onChange: (filters: WorkflowFilter[]) => void;
}) {
  const fields = collection?.fields ?? [];

  if (!collection) {
    return (
      <Text fontSize="xs" color="fg.subtle">
        Choose a table first.
      </Text>
    );
  }

  function update(index: number, patch: Partial<WorkflowFilter>) {
    onChange(
      filters.map((filter, position) => (position === index ? { ...filter, ...patch } : filter)),
    );
  }

  return (
    <Stack gap={2}>
      {filters.map((filter, index) => {
        const field = fields.find((candidate) => candidate.key === filter.field);
        const operators = field ? operatorsFor(field.type) : [];
        return (
          <Stack
            key={index}
            gap={1.5}
            borderWidth="1px"
            borderColor="border"
            borderRadius="l2"
            p={2}
          >
            <Flex gap={2}>
              <NativeSelect.Root size="xs" flex="1">
                <NativeSelect.Field
                  aria-label="Field"
                  value={filter.field}
                  onChange={(event) => {
                    const next = fields.find((candidate) => candidate.key === event.target.value);
                    update(index, {
                      field: event.target.value,
                      operator: next ? (operatorsFor(next.type)[0] ?? 'eq') : 'eq',
                      value: '',
                    });
                  }}
                >
                  {fields.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.name}
                    </option>
                  ))}
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
              <Button
                size="xs"
                variant="ghost"
                aria-label="Remove filter"
                onClick={() => onChange(filters.filter((_, position) => position !== index))}
              >
                <LuX />
              </Button>
            </Flex>

            <NativeSelect.Root size="xs">
              <NativeSelect.Field
                aria-label="Condition"
                value={filter.operator}
                onChange={(event) => update(index, { operator: event.target.value, value: '' })}
              >
                {operators.map((operator) => (
                  <option key={operator} value={operator}>
                    {field ? operatorLabel(field.type, operator) : operator}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>

            {operatorTakesValue(filter.operator) ? (
              <Input
                size="xs"
                placeholder="Value"
                value={
                  typeof filter.value === 'boolean'
                    ? String(filter.value)
                    : String(filter.value ?? '')
                }
                onChange={(event) => update(index, { value: event.target.value })}
              />
            ) : null}
          </Stack>
        );
      })}

      <Button
        size="xs"
        variant="outline"
        alignSelf="flex-start"
        disabled={fields.length === 0 || filters.length >= 25}
        onClick={() => {
          const first = fields[0];
          if (!first) return;
          onChange([
            ...filters,
            { field: first.key, operator: operatorsFor(first.type)[0] ?? 'eq', value: '' },
          ]);
        }}
      >
        <LuPlus /> Add filter
      </Button>
    </Stack>
  );
}
