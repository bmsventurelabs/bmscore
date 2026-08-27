'use client';

import { Button, Flex, Input, NativeSelect, Stack, Text } from '@chakra-ui/react';
import { LuPlus, LuX } from 'react-icons/lu';
import { isRef, type RefOrLiteral } from '@/lib/workflow';

type Mode = 'ref' | 'text' | 'number' | 'boolean' | 'empty';

const MODE_LABELS: Record<Mode, string> = {
  ref: 'From a step',
  text: 'Text',
  number: 'Number',
  boolean: 'Yes / no',
  empty: 'Empty',
};

function modeOf(value: RefOrLiteral): Mode {
  if (isRef(value)) return 'ref';
  if (value === null) return 'empty';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'text';
}

function blankFor(mode: Mode): RefOrLiteral {
  switch (mode) {
    case 'ref':
      return { $ref: '' };
    case 'number':
      return 0;
    case 'boolean':
      return true;
    case 'empty':
      return null;
    default:
      return '';
  }
}

/**
 * One `RefOrLiteral`.
 *
 * The mode selector is the union written out: a reference, or one of the four literal
 * shapes the schema accepts. It exists because a single text box would make every value
 * a string, and a workflow that writes `"5"` into a number field or `"true"` into a
 * checkbox is relying on a coercion that may or may not be there.
 *
 * A reference is a dotted path at an earlier step's output — `trigger.record_id`,
 * `step_1.records.0.id`. There is no expression language behind it, so the input is a
 * plain path and nothing cleverer.
 */
export function ValueInput({
  value,
  onChange,
  placeholder,
  size = 'sm',
}: {
  value: RefOrLiteral;
  onChange: (value: RefOrLiteral) => void;
  placeholder?: string;
  size?: 'xs' | 'sm';
}) {
  const mode = modeOf(value);

  return (
    <Flex gap={2} align="center" width="full">
      <NativeSelect.Root size={size} width="auto" minW="7.5rem" flexShrink={0}>
        <NativeSelect.Field
          aria-label="Value kind"
          value={mode}
          onChange={(event) => onChange(blankFor(event.target.value as Mode))}
        >
          {(Object.keys(MODE_LABELS) as Mode[]).map((option) => (
            <option key={option} value={option}>
              {MODE_LABELS[option]}
            </option>
          ))}
        </NativeSelect.Field>
        <NativeSelect.Indicator />
      </NativeSelect.Root>

      {mode === 'ref' ? (
        <Input
          size={size}
          fontFamily="mono"
          placeholder="step_1.records.0.id"
          value={isRef(value) ? value.$ref : ''}
          onChange={(event) => onChange({ $ref: event.target.value })}
        />
      ) : mode === 'number' ? (
        <Input
          size={size}
          type="number"
          value={typeof value === 'number' ? String(value) : ''}
          onChange={(event) => onChange(event.target.value === '' ? 0 : Number(event.target.value))}
        />
      ) : mode === 'boolean' ? (
        <NativeSelect.Root size={size}>
          <NativeSelect.Field
            aria-label="Value"
            value={value === true ? 'true' : 'false'}
            onChange={(event) => onChange(event.target.value === 'true')}
          >
            <option value="true">Yes</option>
            <option value="false">No</option>
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
      ) : mode === 'empty' ? (
        <Text fontSize="sm" color="fg.subtle" flex="1">
          No value
        </Text>
      ) : (
        <Input
          size={size}
          placeholder={placeholder}
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Flex>
  );
}

/**
 * The `values` map on a create / update / start step.
 *
 * Keys are field keys when the target table is known, so they come from a select rather
 * than being typed — a key that names no field is rejected by the record engine rather
 * than ignored, and typing them by hand is the easiest way to earn that.
 */
export function ValuesEditor({
  values,
  onChange,
  keyOptions,
  keyLabel = 'Field',
}: {
  values: Record<string, RefOrLiteral>;
  onChange: (values: Record<string, RefOrLiteral>) => void;
  /** Available keys; when absent the key is free text (a child workflow's input). */
  keyOptions?: { key: string; name: string }[];
  keyLabel?: string;
}) {
  const entries = Object.entries(values);
  const used = new Set(entries.map(([key]) => key));
  const available = keyOptions?.filter((option) => !used.has(option.key)) ?? [];

  function rename(from: string, to: string) {
    if (!to || to === from) return;
    const next: Record<string, RefOrLiteral> = {};
    for (const [key, value] of entries) next[key === from ? to : key] = value;
    onChange(next);
  }

  function setValue(key: string, value: RefOrLiteral) {
    onChange({ ...values, [key]: value });
  }

  function remove(key: string) {
    const next = { ...values };
    delete next[key];
    onChange(next);
  }

  return (
    <Stack gap={3}>
      {entries.map(([key, value]) => (
        <Stack key={key} gap={1.5} borderWidth="1px" borderColor="border" borderRadius="l2" p={2}>
          <Flex gap={2} align="center">
            {keyOptions ? (
              <NativeSelect.Root size="xs" flex="1">
                <NativeSelect.Field
                  aria-label={keyLabel}
                  value={key}
                  onChange={(event) => rename(key, event.target.value)}
                >
                  <option value={key}>{keyOptions.find((o) => o.key === key)?.name ?? key}</option>
                  {available.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.name}
                    </option>
                  ))}
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
            ) : (
              <Input
                size="xs"
                flex="1"
                fontFamily="mono"
                defaultValue={key}
                onBlur={(event) => rename(key, event.target.value.trim())}
              />
            )}
            <Button size="xs" variant="ghost" aria-label="Remove" onClick={() => remove(key)}>
              <LuX />
            </Button>
          </Flex>
          <ValueInput size="xs" value={value} onChange={(next) => setValue(key, next)} />
        </Stack>
      ))}

      <Button
        size="xs"
        variant="outline"
        alignSelf="flex-start"
        disabled={keyOptions ? available.length === 0 : false}
        onClick={() => {
          const key = keyOptions ? available[0]?.key : `input_${entries.length + 1}`;
          if (key) setValue(key, '');
        }}
      >
        <LuPlus /> Add {keyLabel.toLowerCase()}
      </Button>
    </Stack>
  );
}
