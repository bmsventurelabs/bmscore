/**
 * What each field type supports, mirrored from the backend.
 *
 * This is a *copy* of rules that live in `packages/records/src/field-types.ts`, and it
 * has to be, because `apps/web` is a pure HTTP client and never imports a `@bmscore/*`
 * package. The copy earns its keep by keeping the UI inside what the API will accept:
 * offering `contains` on a boolean, or a sort on a `long_text`, produces a 400 the user
 * did nothing to deserve.
 *
 * If the registry over there gains a type or an operator, this table is the second
 * place to change. Nothing enforces that automatically — the API is still the authority
 * and still rejects anything wrong, so the failure mode is a missing option rather than
 * a broken write.
 */
import type { FieldType, FieldView } from './server/api';

/** Every field type the backend implements, in the order the "add field" menu shows them. */
export const FIELD_TYPES: readonly FieldType[] = [
  'text',
  'long_text',
  'number',
  'boolean',
  'date',
  'datetime',
  'single_select',
  'relationship',
  'user',
  'file',
];

export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  text: 'Text',
  long_text: 'Long text',
  number: 'Number',
  boolean: 'Checkbox',
  date: 'Date',
  datetime: 'Date and time',
  single_select: 'Single select',
  relationship: 'Link to table',
  user: 'Person',
  file: 'Attachment',
};

export const FIELD_TYPE_HINTS: Record<FieldType, string> = {
  text: 'A single line of text.',
  long_text: 'Multiple lines. Cannot be sorted or made unique.',
  number: 'A number, stored exactly.',
  boolean: 'True or false.',
  date: 'A calendar date, with no time.',
  datetime: 'A date and a time, stored with its timezone.',
  single_select: 'One of a fixed set of choices.',
  relationship: 'Links to records in another table.',
  user: 'Someone in this organisation.',
  file: 'Files uploaded against the record.',
};

const TEXT_OPERATORS = [
  'eq',
  'neq',
  'contains',
  'starts_with',
  'in',
  'is_empty',
  'is_not_empty',
] as const;

const ORDERED_OPERATORS = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'is_empty',
  'is_not_empty',
] as const;

const BOOLEAN_OPERATORS = ['eq', 'neq', 'is_empty', 'is_not_empty'] as const;

const OPERATORS_BY_TYPE: Record<FieldType, readonly string[]> = {
  text: TEXT_OPERATORS,
  long_text: TEXT_OPERATORS,
  number: ORDERED_OPERATORS,
  boolean: BOOLEAN_OPERATORS,
  date: ORDERED_OPERATORS,
  datetime: ORDERED_OPERATORS,
  single_select: TEXT_OPERATORS,
  user: TEXT_OPERATORS,
  relationship: ['links_to', 'is_empty', 'is_not_empty'],
  file: ['is_empty', 'is_not_empty'],
};

export const OPERATOR_LABELS: Record<string, string> = {
  eq: 'is',
  neq: 'is not',
  gt: 'is after',
  gte: 'is on or after',
  lt: 'is before',
  lte: 'is on or before',
  contains: 'contains',
  starts_with: 'starts with',
  in: 'is any of',
  is_empty: 'is empty',
  is_not_empty: 'is not empty',
  links_to: 'links to record',
};

/** Comparison words read better as words for ordered *numbers* than as dates. */
const NUMERIC_OPERATOR_LABELS: Record<string, string> = {
  gt: 'is greater than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
};

export function operatorLabel(fieldType: FieldType, operator: string): string {
  if (fieldType === 'number' && NUMERIC_OPERATOR_LABELS[operator]) {
    return NUMERIC_OPERATOR_LABELS[operator]!;
  }
  return OPERATOR_LABELS[operator] ?? operator;
}

export function operatorsFor(fieldType: FieldType): readonly string[] {
  return OPERATORS_BY_TYPE[fieldType] ?? [];
}

/** `is_empty` / `is_not_empty` take no value; every other operator does. */
export function operatorTakesValue(operator: string): boolean {
  return operator !== 'is_empty' && operator !== 'is_not_empty';
}

const SORTABLE: ReadonlySet<FieldType> = new Set<FieldType>([
  'text',
  'number',
  'boolean',
  'date',
  'datetime',
  'single_select',
  'user',
]);

export function isSortable(fieldType: FieldType): boolean {
  return SORTABLE.has(fieldType);
}

/** Only these two live outside the row, and neither can be written through the record API. */
export function isSidecar(fieldType: FieldType): boolean {
  return fieldType === 'relationship' || fieldType === 'file';
}

/**
 * `file` fields are attached through the files API, which owns the S3 object lifecycle.
 * `RecordEngine.planWrite` refuses them outright, so the drawer shows them read-only.
 */
export function isEditable(fieldType: FieldType): boolean {
  return fieldType !== 'file';
}

/** Managed unique indexes are only offered where the backend allows one. */
export function allowsUnique(fieldType: FieldType): boolean {
  return fieldType === 'text' || fieldType === 'number';
}

/**
 * Sort and filter may also target the fixed system columns every collection carries.
 * Matches `SORTABLE_SYSTEM_COLUMNS` in the query builder.
 */
export const SYSTEM_COLUMNS = [
  { key: 'id', label: 'Record ID', type: 'text' as FieldType },
  { key: 'created_at', label: 'Created', type: 'datetime' as FieldType },
  { key: 'updated_at', label: 'Updated', type: 'datetime' as FieldType },
  { key: 'created_by', label: 'Created by', type: 'user' as FieldType },
  { key: 'updated_by', label: 'Updated by', type: 'user' as FieldType },
];

/**
 * The field a linked record is labelled by: the first text-ish field by position.
 *
 * Convention, not configuration — `labelField` in the records package picks the same
 * one, and the picker has to agree with it or a record would read differently in the
 * drawer than in the cell that links to it.
 */
export function labelFieldKey(fields: FieldView[]): string | undefined {
  return fields.find((field) => field.type === 'text' || field.type === 'single_select')?.key;
}
