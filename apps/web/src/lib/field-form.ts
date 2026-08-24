/**
 * Translating between HTML forms and the API's JSON.
 *
 * A form gives you strings. The API wants real types — a number field must send `12`,
 * not `"12"`, or the record engine rejects it. This module is the one place that
 * conversion happens, and it is pure so it can be tested without a browser or a server.
 */
import type { FieldType, FieldView, NewFieldInput, RecordFieldValue } from './server/api';

/** Types a user may pick when creating a field. Matches plan.md §14. */
export const FIELD_TYPES: { value: FieldType; label: string }[] = [
  { value: 'text', label: 'Text' },
  { value: 'long_text', label: 'Long text' },
  { value: 'number', label: 'Number' },
  { value: 'boolean', label: 'Checkbox' },
  { value: 'date', label: 'Date' },
  { value: 'datetime', label: 'Date and time' },
  { value: 'single_select', label: 'Single select' },
  { value: 'relationship', label: 'Link to records' },
  { value: 'user', label: 'Person' },
  { value: 'file', label: 'Files' },
];

const KNOWN_TYPES = new Set<string>(FIELD_TYPES.map((entry) => entry.value));

function isFieldType(value: string): value is FieldType {
  return KNOWN_TYPES.has(value);
}

/** `choices` arrives as one comma- or newline-separated string. */
export function parseChoices(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\n,]/)
        .map((choice) => choice.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Reads repeated `field.<index>.<property>` inputs out of a form.
 *
 * Indices need not be contiguous — the "add field" control appends rows and the
 * "remove" control deletes them without renumbering, so gaps are normal.
 */
export function parseFieldRows(form: FormData): NewFieldInput[] {
  const indices = new Set<string>();
  for (const key of form.keys()) {
    const match = /^field\.(\d+)\./.exec(key);
    if (match) indices.add(match[1]!);
  }

  const rows: NewFieldInput[] = [];

  for (const index of [...indices].sort((a, b) => Number(a) - Number(b))) {
    const name = String(form.get(`field.${index}.name`) ?? '').trim();
    const type = String(form.get(`field.${index}.type`) ?? '').trim();

    // A blank row is an unfilled one, not an error.
    if (!name) continue;

    if (!isFieldType(type)) {
      throw new Error(`"${name}" has an unknown field type`);
    }

    const field: NewFieldInput = {
      name,
      type,
      required: form.get(`field.${index}.required`) === 'on',
      unique: form.get(`field.${index}.unique`) === 'on',
    };

    if (type === 'single_select') {
      const choices = parseChoices(String(form.get(`field.${index}.choices`) ?? ''));
      if (choices.length === 0) {
        throw new Error(`"${name}" is a single select and needs at least one choice`);
      }
      field.options = { choices };
    }

    if (type === 'relationship') {
      const target = String(form.get(`field.${index}.relatedCollection`) ?? '').trim();
      if (!target) throw new Error(`"${name}" links to records, so it needs a target collection`);
      field.relatedCollection = target;
    }

    rows.push(field);
  }

  return rows;
}

/**
 * Converts a submitted record form into the API's value shape.
 *
 * Only fields actually present in the form are included, so a partial form produces a
 * partial update rather than blanking everything it did not mention. File fields are
 * skipped: they are written through the upload endpoints, never with the record.
 */
export function parseRecordValues(
  form: FormData,
  fields: readonly FieldView[],
): Record<string, unknown> {
  const values: Record<string, unknown> = {};

  for (const field of fields) {
    if (field.type === 'file') continue;

    const name = `value.${field.key}`;
    if (!form.has(name)) continue;

    if (field.type === 'relationship') {
      values[field.key] = form.getAll(name).map(String).filter(Boolean);
      continue;
    }

    const raw = form.getAll(name).map(String);
    // A checkbox posts a hidden "false" followed by "true" when ticked; last wins.
    const value = raw[raw.length - 1] ?? '';

    switch (field.type) {
      case 'number':
        values[field.key] = value === '' ? null : Number(value);
        break;
      case 'boolean':
        values[field.key] = value === 'true' || value === 'on';
        break;
      case 'datetime':
        // `datetime-local` yields "2025-03-01T08:30" with no zone; treat it as local
        // time and send an absolute instant.
        values[field.key] = value === '' ? null : new Date(value).toISOString();
        break;
      default:
        values[field.key] = value === '' ? null : value;
    }
  }

  return values;
}

/** Renders a value for the grid. Kept next to the parser so the pair stays consistent. */
export function formatFieldValue(field: FieldView, value: RecordFieldValue): string {
  if (value === null || value === undefined) return '';

  switch (field.type) {
    case 'boolean':
      return value ? 'Yes' : 'No';
    case 'datetime':
      return typeof value === 'string' ? new Date(value).toLocaleString() : String(value);
    case 'relationship':
      return Array.isArray(value)
        ? value.map((link) => ('label' in link ? (link.label ?? `#${link.id}`) : '')).join(', ')
        : '';
    case 'file':
      return Array.isArray(value)
        ? value.map((file) => ('file_name' in file ? file.file_name : '')).join(', ')
        : '';
    default:
      return String(value);
  }
}

/** Which operators the filter UI should offer for a field. Mirrors the API's rules. */
export function operatorsFor(type: FieldType): { value: string; label: string }[] {
  switch (type) {
    case 'number':
    case 'date':
    case 'datetime':
      return [
        { value: 'eq', label: 'is' },
        { value: 'neq', label: 'is not' },
        { value: 'gt', label: 'is after' },
        { value: 'gte', label: 'is on or after' },
        { value: 'lt', label: 'is before' },
        { value: 'lte', label: 'is on or before' },
        { value: 'is_empty', label: 'is empty' },
        { value: 'is_not_empty', label: 'is not empty' },
      ];
    case 'boolean':
      return [
        { value: 'eq', label: 'is' },
        { value: 'is_empty', label: 'is empty' },
        { value: 'is_not_empty', label: 'is not empty' },
      ];
    case 'relationship':
      return [
        { value: 'links_to', label: 'links to' },
        { value: 'is_empty', label: 'is empty' },
        { value: 'is_not_empty', label: 'is not empty' },
      ];
    case 'file':
      return [
        { value: 'is_empty', label: 'is empty' },
        { value: 'is_not_empty', label: 'is not empty' },
      ];
    default:
      return [
        { value: 'eq', label: 'is' },
        { value: 'neq', label: 'is not' },
        { value: 'contains', label: 'contains' },
        { value: 'starts_with', label: 'starts with' },
        { value: 'is_empty', label: 'is empty' },
        { value: 'is_not_empty', label: 'is not empty' },
      ];
  }
}

/** Operators that take no value, so the UI hides the value input. */
export const VALUELESS_OPERATORS = new Set(['is_empty', 'is_not_empty']);

/** Field types that cannot be sorted on — the API refuses them. */
export const UNSORTABLE_TYPES = new Set<FieldType>(['relationship', 'file', 'long_text']);

/**
 * Builds the query the API expects from URL search params.
 *
 * Filters live in the URL so a filtered view is linkable and survives a reload, but
 * they are kept to one filter at a time: a full boolean builder is more UI than the
 * MVP needs, and the API supports the general form whenever it is wanted.
 */
export function queryFromParams(
  params: URLSearchParams,
  fields: readonly FieldView[],
): {
  filters: { field: string; operator: string; value?: string }[];
  sort: { field: string; direction: 'asc' | 'desc' } | null;
  cursor: string | null;
} {
  const filterField = params.get('f');
  const filterOperator = params.get('op');
  const filterValue = params.get('v');

  const known = new Set(fields.map((field) => field.key));
  const filters =
    filterField && filterOperator && known.has(filterField)
      ? [
          VALUELESS_OPERATORS.has(filterOperator)
            ? { field: filterField, operator: filterOperator }
            : { field: filterField, operator: filterOperator, value: filterValue ?? '' },
        ]
      : [];

  const sortField = params.get('sort');
  const sort =
    sortField && (known.has(sortField) || sortField === 'created_at' || sortField === 'updated_at')
      ? {
          field: sortField,
          direction: params.get('dir') === 'desc' ? ('desc' as const) : ('asc' as const),
        }
      : null;

  return { filters, sort, cursor: params.get('cursor') };
}
