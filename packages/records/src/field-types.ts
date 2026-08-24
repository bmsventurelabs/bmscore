/**
 * The field type registry (plan.md §14).
 *
 * Each supported type declares how it is stored and how an incoming value is checked.
 * Two storage kinds exist:
 *
 *   `column`    — a real, typed PostgreSQL column on the collection's table. This is
 *                 what makes the system "real tables, not EAV" (plan.md lines 606-612):
 *                 `Mileage` really is `field_102 numeric`, so Postgres does the type
 *                 enforcement, the indexes are real indexes, and a filter is a normal
 *                 predicate rather than a JSON extraction.
 *
 *   `sidecar`   — the value lives outside the collection's row. `relationship` owns a
 *                 junction table (links are many-to-many, so they cannot be a column);
 *                 `file` owns nothing at all and reads back from `core.file_objects`.
 *
 * A sidecar field still records a `physical_column` in `core.fields` — the column is
 * `NOT NULL UNIQUE` there — but no such column exists on the table. Reach for
 * `storage` rather than assuming `physicalColumn` names something you can SELECT.
 */
import { InvalidFieldValueError, UnknownFieldTypeError } from './errors.js';
import type { FieldMetadata, FieldType } from './types.js';

export type FieldStorage = 'column' | 'sidecar';

interface FieldTypeDefinition {
  storage: FieldStorage;
  /** PostgreSQL column type, for `storage: 'column'` only. */
  columnType?: string;
  /** Operators that make sense against this type. */
  operators: ReadonlySet<string>;
  /** May a managed unique index be created for it? */
  uniqueAllowed: boolean;
  sortable: boolean;
}

const TEXT_OPERATORS = new Set([
  'eq',
  'neq',
  'contains',
  'starts_with',
  'in',
  'is_empty',
  'is_not_empty',
]);
const ORDERED_OPERATORS = new Set([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'is_empty',
  'is_not_empty',
]);
const BOOLEAN_OPERATORS = new Set(['eq', 'neq', 'is_empty', 'is_not_empty']);

const REGISTRY: Record<FieldType, FieldTypeDefinition> = {
  text: {
    storage: 'column',
    columnType: 'TEXT',
    operators: TEXT_OPERATORS,
    uniqueAllowed: true,
    sortable: true,
  },
  long_text: {
    storage: 'column',
    columnType: 'TEXT',
    operators: TEXT_OPERATORS,
    uniqueAllowed: false,
    sortable: false,
  },
  number: {
    storage: 'column',
    columnType: 'NUMERIC',
    operators: ORDERED_OPERATORS,
    uniqueAllowed: true,
    sortable: true,
  },
  boolean: {
    storage: 'column',
    columnType: 'BOOLEAN',
    operators: BOOLEAN_OPERATORS,
    uniqueAllowed: false,
    sortable: true,
  },
  date: {
    storage: 'column',
    columnType: 'DATE',
    operators: ORDERED_OPERATORS,
    uniqueAllowed: false,
    sortable: true,
  },
  datetime: {
    storage: 'column',
    columnType: 'TIMESTAMPTZ',
    operators: ORDERED_OPERATORS,
    uniqueAllowed: false,
    sortable: true,
  },
  single_select: {
    storage: 'column',
    columnType: 'TEXT',
    operators: TEXT_OPERATORS,
    uniqueAllowed: false,
    sortable: true,
  },
  /** Holds a Cognito user id; membership is verified by the API, not here. */
  user: {
    storage: 'column',
    columnType: 'TEXT',
    operators: TEXT_OPERATORS,
    uniqueAllowed: false,
    sortable: true,
  },
  relationship: {
    storage: 'sidecar',
    operators: new Set(['links_to', 'is_empty', 'is_not_empty']),
    uniqueAllowed: false,
    sortable: false,
  },
  file: {
    storage: 'sidecar',
    operators: new Set(['is_empty', 'is_not_empty']),
    uniqueAllowed: false,
    sortable: false,
  },
};

export function fieldTypeDefinition(fieldType: FieldType): FieldTypeDefinition {
  const definition = REGISTRY[fieldType];
  if (!definition) throw new UnknownFieldTypeError(fieldType);
  return definition;
}

export function storageOf(fieldType: FieldType): FieldStorage {
  return fieldTypeDefinition(fieldType).storage;
}

/** True when the field has a real column that can appear in SELECT/INSERT/UPDATE. */
export function hasColumn(field: FieldMetadata): boolean {
  return storageOf(field.fieldType) === 'column';
}

export function columnTypeFor(fieldType: FieldType): string {
  const definition = fieldTypeDefinition(fieldType);
  if (definition.storage !== 'column' || !definition.columnType) {
    throw new UnknownFieldTypeError(`${fieldType} has no column type`);
  }
  return definition.columnType;
}

export function supportsOperator(fieldType: FieldType, operator: string): boolean {
  return fieldTypeDefinition(fieldType).operators.has(operator);
}

export function isSortable(fieldType: FieldType): boolean {
  return fieldTypeDefinition(fieldType).sortable;
}

export function allowsUniqueIndex(fieldType: FieldType): boolean {
  return fieldTypeDefinition(fieldType).uniqueAllowed;
}

// ---------------------------------------------------------------------------
// Value coercion
// ---------------------------------------------------------------------------

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates one incoming value against its field, returning what should be bound to
 * the query. Always returns a value safe to pass as a `$n` parameter — never SQL.
 *
 * `null` clears the field. Required-ness is enforced here rather than with a NOT NULL
 * constraint: a required field added to an already-populated collection could not be
 * NOT NULL without a backfill value we have no way to invent, and having the rule live
 * in one place beats having it depend on when the field happened to be created.
 */
export function coerceScalarValue(
  field: FieldMetadata,
  raw: unknown,
): string | number | boolean | null {
  if (raw === null || raw === undefined || raw === '') {
    if (field.isRequired) {
      throw new InvalidFieldValueError(field.key, 'a value is required');
    }
    return null;
  }

  switch (field.fieldType) {
    case 'text':
    case 'long_text': {
      if (typeof raw !== 'string') {
        throw new InvalidFieldValueError(field.key, 'expected text');
      }
      return raw;
    }

    case 'number': {
      const value = typeof raw === 'number' ? raw : Number(raw);
      if (typeof raw !== 'number' && typeof raw !== 'string') {
        throw new InvalidFieldValueError(field.key, 'expected a number');
      }
      if (!Number.isFinite(value)) {
        throw new InvalidFieldValueError(field.key, 'expected a finite number');
      }
      return value;
    }

    case 'boolean': {
      if (typeof raw === 'boolean') return raw;
      if (raw === 'true') return true;
      if (raw === 'false') return false;
      throw new InvalidFieldValueError(field.key, 'expected true or false');
    }

    case 'date': {
      if (typeof raw !== 'string' || !DATE_PATTERN.test(raw)) {
        throw new InvalidFieldValueError(field.key, 'expected a date as YYYY-MM-DD');
      }
      // Rejects 2025-02-30, which the pattern alone accepts.
      const parsed = new Date(`${raw}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(raw)) {
        throw new InvalidFieldValueError(field.key, 'not a real calendar date');
      }
      return raw;
    }

    case 'datetime': {
      if (typeof raw !== 'string') {
        throw new InvalidFieldValueError(field.key, 'expected an ISO 8601 timestamp');
      }
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) {
        throw new InvalidFieldValueError(field.key, 'expected an ISO 8601 timestamp');
      }
      return parsed.toISOString();
    }

    case 'single_select': {
      if (typeof raw !== 'string') {
        throw new InvalidFieldValueError(field.key, 'expected one of the configured choices');
      }
      const choices = field.options.choices ?? [];
      if (!choices.includes(raw)) {
        throw new InvalidFieldValueError(
          field.key,
          `"${raw}" is not one of the configured choices (${choices.join(', ') || 'none configured'})`,
        );
      }
      return raw;
    }

    case 'user': {
      if (typeof raw !== 'string') {
        throw new InvalidFieldValueError(field.key, 'expected a user id');
      }
      return raw;
    }

    case 'relationship':
    case 'file': {
      throw new InvalidFieldValueError(field.key, 'this field is not stored as a column');
    }

    default: {
      // Exhaustiveness guard: adding a field type without handling it fails here.
      const exhaustive: never = field.fieldType;
      throw new UnknownFieldTypeError(String(exhaustive));
    }
  }
}

/** Relationship writes are a full replacement of the link set: an array of record ids. */
export function coerceLinkIds(field: FieldMetadata, raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new InvalidFieldValueError(field.key, 'expected an array of record ids');
  }

  const ids = raw.map((entry) => {
    if (typeof entry === 'string' && /^\d+$/.test(entry)) return entry;
    if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0) return String(entry);
    throw new InvalidFieldValueError(field.key, 'link ids must be positive integers');
  });

  if (field.isRequired && ids.length === 0) {
    throw new InvalidFieldValueError(field.key, 'at least one link is required');
  }
  return [...new Set(ids)];
}
