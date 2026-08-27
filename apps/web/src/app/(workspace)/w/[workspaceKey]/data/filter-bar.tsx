'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Flex, Input, NativeSelect, Stack, Text } from '@chakra-ui/react';
import { LuFilter, LuPlus, LuX } from 'react-icons/lu';
import { SYSTEM_COLUMNS, operatorLabel, operatorTakesValue, operatorsFor } from '@/lib/fields';
import type { FieldType, FieldView, Filter } from '@/lib/server/api';
import { MAX_FILTERS, toSearchParams, withFilters, type TableView } from '@/lib/table-view';

interface FilterBarProps {
  fields: FieldView[];
  view: TableView;
  basePath: string;
}

interface Target {
  key: string;
  label: string;
  type: FieldType;
  choices?: string[];
}

/**
 * The filter row, directly under the table tabs.
 *
 * Every control here is narrowed by what the backend actually supports for the chosen
 * field's type: `contains` is offered on text but not on a checkbox, `links_to` only on
 * a link field, and comparison operators only where the column is ordered. The registry
 * in the records package is the authority and would return a 400 either way — the point
 * of mirroring it is that the user never gets offered the 400.
 *
 * Applying writes the filters into the URL, which is what the server component reads.
 * That keeps the grid server-rendered and makes a filtered view a link.
 */
export function FilterBar({ fields, view, basePath }: FilterBarProps) {
  const router = useRouter();
  const [draft, setDraft] = useState<Filter[]>(view.filters);
  const [match, setMatch] = useState<'all' | 'any'>(view.match);

  const targets: Target[] = [
    ...fields.map((field) => ({
      key: field.key,
      label: field.name,
      type: field.type,
      choices: field.options.choices,
    })),
    ...SYSTEM_COLUMNS.map((column) => ({
      key: column.key,
      label: column.label,
      type: column.type,
    })),
  ];

  const targetFor = (key: string): Target | undefined =>
    targets.find((target) => target.key === key);

  function apply(filters: Filter[], nextMatch: 'all' | 'any') {
    // Drop half-built rows: a filter with no field, or one whose operator wants a value
    // it has not been given, would be rejected by the API as an invalid query.
    const usable = filters.filter(
      (filter) =>
        filter.field &&
        filter.operator &&
        (!operatorTakesValue(filter.operator) ||
          (filter.value !== undefined && filter.value !== '')),
    );
    router.push(`${basePath}${toSearchParams(withFilters(view, usable, nextMatch))}`);
  }

  function update(index: number, patch: Partial<Filter>) {
    setDraft((current) =>
      current.map((filter, position) => (position === index ? { ...filter, ...patch } : filter)),
    );
  }

  const dirty = JSON.stringify(draft) !== JSON.stringify(view.filters) || match !== view.match;

  return (
    <Stack gap={2} py={2}>
      <Flex align="center" gap={2} wrap="wrap">
        <Flex align="center" gap={1.5} color="fg.muted">
          <LuFilter size={14} />
          <Text fontSize="sm">Filter</Text>
        </Flex>

        {draft.length > 1 ? (
          <NativeSelect.Root size="xs" width="auto">
            <NativeSelect.Field
              aria-label="Match all or any"
              value={match}
              onChange={(event) => setMatch(event.target.value as 'all' | 'any')}
            >
              <option value="all">match all</option>
              <option value="any">match any</option>
            </NativeSelect.Field>
            <NativeSelect.Indicator />
          </NativeSelect.Root>
        ) : null}

        <Button
          size="xs"
          variant="ghost"
          disabled={draft.length >= MAX_FILTERS}
          onClick={() => {
            const first = targets[0];
            if (!first) return;
            setDraft((current) => [
              ...current,
              { field: first.key, operator: operatorsFor(first.type)[0] ?? 'eq', value: '' },
            ]);
          }}
        >
          <LuPlus /> Add filter
        </Button>

        {dirty ? (
          <Button size="xs" onClick={() => apply(draft, match)}>
            Apply
          </Button>
        ) : null}

        {view.filters.length > 0 ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setDraft([]);
              setMatch('all');
              apply([], 'all');
            }}
          >
            Clear
          </Button>
        ) : null}
      </Flex>

      {draft.map((filter, index) => {
        const target = targetFor(filter.field);
        const operators = target ? operatorsFor(target.type) : [];
        const takesValue = operatorTakesValue(filter.operator);

        return (
          <Flex key={index} align="center" gap={2} wrap="wrap">
            <NativeSelect.Root size="xs" width="auto" minW="9rem">
              <NativeSelect.Field
                aria-label="Field"
                value={filter.field}
                onChange={(event) => {
                  const next = targetFor(event.target.value);
                  // Changing the field can invalidate the operator — a `contains` left
                  // over from a text field is not legal on a checkbox — so it resets to
                  // the first one the new type allows.
                  update(index, {
                    field: event.target.value,
                    operator: next ? (operatorsFor(next.type)[0] ?? 'eq') : 'eq',
                    value: '',
                  });
                }}
              >
                {targets.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>

            <NativeSelect.Root size="xs" width="auto" minW="8rem">
              <NativeSelect.Field
                aria-label="Condition"
                value={filter.operator}
                onChange={(event) => update(index, { operator: event.target.value, value: '' })}
              >
                {operators.map((operator) => (
                  <option key={operator} value={operator}>
                    {target ? operatorLabel(target.type, operator) : operator}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>

            {takesValue ? (
              <FilterValue
                target={target}
                operator={filter.operator}
                value={filter.value}
                onChange={(value) => update(index, { value })}
              />
            ) : null}

            <Button
              size="xs"
              variant="ghost"
              aria-label="Remove filter"
              onClick={() => {
                const next = draft.filter((_, position) => position !== index);
                setDraft(next);
                apply(next, next.length > 1 ? match : 'all');
              }}
            >
              <LuX />
            </Button>
          </Flex>
        );
      })}
    </Stack>
  );
}

function FilterValue({
  target,
  operator,
  value,
  onChange,
}: {
  target: Target | undefined;
  operator: string;
  value: Filter['value'];
  onChange: (value: Filter['value']) => void;
}) {
  // `in` takes a list. Comma-separated is the only shape a single text box can express,
  // and the API takes an array of strings, so it is split on the way out.
  if (operator === 'in') {
    return (
      <Input
        size="xs"
        width="16rem"
        placeholder="Comma separated"
        value={Array.isArray(value) ? value.join(', ') : String(value ?? '')}
        onChange={(event) =>
          onChange(
            event.target.value
              .split(',')
              .map((part) => part.trim())
              .filter(Boolean),
          )
        }
      />
    );
  }

  if (target?.type === 'boolean') {
    return (
      <NativeSelect.Root size="xs" width="auto">
        <NativeSelect.Field
          aria-label="Value"
          value={value === true ? 'true' : value === false ? 'false' : ''}
          onChange={(event) => onChange(event.target.value === 'true')}
        >
          <option value="">—</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </NativeSelect.Field>
        <NativeSelect.Indicator />
      </NativeSelect.Root>
    );
  }

  if (target?.type === 'single_select' && target.choices?.length) {
    return (
      <NativeSelect.Root size="xs" width="auto" minW="9rem">
        <NativeSelect.Field
          aria-label="Value"
          value={String(value ?? '')}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">—</option>
          {target.choices.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </NativeSelect.Field>
        <NativeSelect.Indicator />
      </NativeSelect.Root>
    );
  }

  const inputType =
    target?.type === 'number'
      ? 'number'
      : target?.type === 'date'
        ? 'date'
        : target?.type === 'datetime'
          ? 'datetime-local'
          : 'text';

  return (
    <Input
      size="xs"
      width="14rem"
      type={inputType}
      value={typeof value === 'boolean' ? '' : String(value ?? '')}
      onChange={(event) => {
        const raw = event.target.value;
        if (target?.type === 'number') return onChange(raw === '' ? '' : Number(raw));
        if (target?.type === 'datetime' && raw !== '') {
          return onChange(new Date(raw).toISOString());
        }
        onChange(raw);
      }}
    />
  );
}
