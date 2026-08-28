'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Box, Flex, Icon, Input, NativeSelect, Stack, Text } from '@chakra-ui/react';
import { LuArrowDown, LuArrowUp, LuFilter, LuListFilter, LuPlus, LuX } from 'react-icons/lu';
import { EditorSurface } from '@/components/editor';
import { ToolbarButton } from '@/components/ui/toolbar-button';
import { MenuContent, MenuItem, MenuItemGroup, MenuRoot, MenuTrigger } from '@/components/ui/menu';
import {
  SYSTEM_COLUMNS,
  isSortable,
  operatorLabel,
  operatorTakesValue,
  operatorsFor,
} from '@/lib/fields';
import type { FieldType, FieldView, Filter } from '@/lib/server/api';
import {
  MAX_FILTERS,
  toSearchParams,
  withFilters,
  withSort,
  withoutSort,
  type TableView,
} from '@/lib/table-view';

interface Target {
  key: string;
  label: string;
  type: FieldType;
  choices?: string[];
}

/**
 * The view controls, as a toolbar rather than a permanently open form.
 *
 * The filter editor used to sit open above the grid whether or not anything was filtered,
 * costing two rows of vertical space on every table to offer a control most visits do not
 * use. It is behind a toolbar button now, which opens with the current filters in it and
 * says how many are applied without being opened.
 *
 * Sort was previously only reachable by clicking a column header, which is discoverable
 * enough to *set* and impossible to *clear* — there was no way back to unsorted, and
 * `withoutSort` had sat unused since it was written. It is a menu now, and the column
 * headers still work.
 *
 * Both write into the URL, which the Server Component above reads. That is what keeps the
 * grid server-rendered and makes a filtered, sorted view a link somebody can send.
 */
export function ViewToolbar({
  fields,
  view,
  basePath,
  /** Rendered at the right of the strip — the add-field control, when permitted. */
  trailing,
}: {
  fields: FieldView[];
  view: TableView;
  basePath: string;
  trailing?: React.ReactNode;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(view.filters.length > 0);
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

  const sortable = targets.filter((target) => isSortable(target.type));
  const sortLabel = view.sort ? (targetFor(view.sort.field)?.label ?? view.sort.field) : null;

  function go(next: TableView) {
    router.push(`${basePath}${toSearchParams(next)}`);
  }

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
    go(withFilters(view, usable, nextMatch));
  }

  function update(index: number, patch: Partial<Filter>) {
    setDraft((current) =>
      current.map((filter, position) => (position === index ? { ...filter, ...patch } : filter)),
    );
  }

  const dirty = JSON.stringify(draft) !== JSON.stringify(view.filters) || match !== view.match;

  return (
    <>
      <EditorSurface.Toolbar>
        <ToolbarButton
          type="button"
          onClick={() => setOpen((current) => !current)}
          data-selected={view.filters.length > 0 ? '' : undefined}
          aria-expanded={open}
        >
          <Icon asChild boxSize={3.5}>
            <LuFilter />
          </Icon>
          {view.filters.length > 0 ? `Filter (${view.filters.length})` : 'Filter'}
        </ToolbarButton>

        <MenuRoot>
          <MenuTrigger asChild>
            <ToolbarButton type="button" data-selected={view.sort ? '' : undefined}>
              <Icon asChild boxSize={3.5}>
                <LuListFilter />
              </Icon>
              {sortLabel ? `Sorted by ${sortLabel}` : 'Sort'}
              {view.sort ? (
                <Icon asChild boxSize={3}>
                  {view.sort.direction === 'asc' ? <LuArrowUp /> : <LuArrowDown />}
                </Icon>
              ) : null}
            </ToolbarButton>
          </MenuTrigger>
          <MenuContent minW="14rem">
            <MenuItemGroup title="Sort by">
              {sortable.map((target) => (
                <MenuItem
                  key={target.key}
                  value={target.key}
                  onClick={() => go(withSort(view, target.key))}
                >
                  {target.label}
                  {view.sort?.field === target.key ? (
                    <Box ms="auto" color="fg.muted">
                      {view.sort.direction === 'asc' ? '↑' : '↓'}
                    </Box>
                  ) : null}
                </MenuItem>
              ))}
            </MenuItemGroup>
            {view.sort ? (
              <MenuItem value="__clear" onClick={() => go(withoutSort(view))}>
                Clear sort
              </MenuItem>
            ) : null}
          </MenuContent>
        </MenuRoot>

        {view.filters.length > 0 || view.sort ? (
          <ToolbarButton
            type="button"
            onClick={() => {
              setDraft([]);
              setMatch('all');
              go(withoutSort(withFilters(view, [], 'all')));
            }}
          >
            Reset view
          </ToolbarButton>
        ) : null}

        {trailing ? <Box ms="auto">{trailing}</Box> : null}
      </EditorSurface.Toolbar>

      {open ? (
        <Box
          flexShrink={0}
          px={4}
          py={2.5}
          bg="bg.subtle"
          borderBottomWidth="1px"
          borderColor="border"
        >
          <Stack gap={2}>
            <Flex align="center" gap={2} wrap="wrap">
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

              <ToolbarButton
                type="button"
                emphasis="outline"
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
                <Icon asChild boxSize={3.5}>
                  <LuPlus />
                </Icon>
                Add filter
              </ToolbarButton>

              {dirty ? (
                <ToolbarButton type="button" emphasis="primary" onClick={() => apply(draft, match)}>
                  Apply
                </ToolbarButton>
              ) : null}

              {draft.length === 0 ? (
                <Text fontSize="xs" color="fg.muted">
                  Every record is shown.
                </Text>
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
                        // Changing the field can invalidate the operator — a `contains`
                        // left over from a text field is not legal on a checkbox — so it
                        // resets to the first one the new type allows.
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
                      onChange={(event) =>
                        update(index, { operator: event.target.value, value: '' })
                      }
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

                  <ToolbarButton
                    type="button"
                    aria-label="Remove filter"
                    onClick={() => {
                      const next = draft.filter((_, position) => position !== index);
                      setDraft(next);
                      apply(next, next.length > 1 ? match : 'all');
                    }}
                  >
                    <Icon asChild boxSize={3.5}>
                      <LuX />
                    </Icon>
                  </ToolbarButton>
                </Flex>
              );
            })}
          </Stack>
        </Box>
      ) : null}
    </>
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
