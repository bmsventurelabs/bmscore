/**
 * Turns a validated ListQuery into SQL.
 *
 * Two rules hold throughout, and they are the whole reason this file is separate and
 * separately tested:
 *
 *   1. Identifiers are only ever generated names, run through `quoteIdent`.
 *   2. Values are only ever bind parameters. Nothing a caller supplies is concatenated
 *      into a SQL string — not a filter value, not a sort direction, not a limit.
 *
 * plan.md line 758: "Never allow browser-provided SQL."
 */
import {
  DATA_SCHEMA,
  SYSTEM_COLUMNS,
  isSystemColumn,
  qualified,
  quoteIdent,
  relationshipTableName,
} from './identifiers.js';
import { hasColumn, isSortable, supportsOperator } from './field-types.js';
import { coerceScalarValue } from './field-types.js';
import { fieldByKey } from './metadata.js';
import { InvalidQueryError } from './errors.js';
import { decodeCursor } from './cursor.js';
import type { CollectionMetadata, FieldMetadata, Filter, ListQuery, Sort } from './types.js';

/** Alias for the collection's own table in every generated statement. */
export const ROW_ALIAS = 't';

/**
 * "Not in the trash", table-qualified.
 *
 * Qualified with the alias on purpose. A bare `deleted_at IS NULL` reads the same and
 * works in a single-table query, then becomes ambiguous the moment the statement joins
 * another table that also has the column — which every relationship hydration does.
 * `decisions.md` §3 records that failure: it surfaces as `column reference is
 * ambiguous`, at run time, inside the worker. Qualifying it here means the mistake
 * cannot be made by copying this constant.
 */
export const LIVE_ROWS = `${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.deletedAt)} IS NULL`;

/** Accumulates bind parameters so callers never hand-count `$n`. */
export class Params {
  private readonly values: unknown[] = [];

  add(value: unknown): string {
    this.values.push(value);
    return `$${String(this.values.length)}`;
  }

  get all(): unknown[] {
    return [...this.values];
  }

  get length(): number {
    return this.values.length;
  }
}

/** Sort and filter targets may be a user field or one of the fixed system columns. */
type Target =
  { kind: 'system'; column: string; textual: boolean } | { kind: 'field'; field: FieldMetadata };

const SORTABLE_SYSTEM_COLUMNS = new Set<string>([
  SYSTEM_COLUMNS.id,
  SYSTEM_COLUMNS.createdAt,
  SYSTEM_COLUMNS.updatedAt,
  SYSTEM_COLUMNS.createdBy,
  SYSTEM_COLUMNS.updatedBy,
]);

function resolveTarget(collection: CollectionMetadata, key: string): Target {
  if (isSystemColumn(key) && SORTABLE_SYSTEM_COLUMNS.has(key)) {
    const textual = key === SYSTEM_COLUMNS.createdBy || key === SYSTEM_COLUMNS.updatedBy;
    return { kind: 'system', column: key, textual };
  }

  const field = fieldByKey(collection, key);
  if (!field) {
    throw new InvalidQueryError(`Unknown field "${key}" on collection "${collection.key}"`);
  }
  return { kind: 'field', field };
}

/** `t."field_101"` */
function columnRef(target: Target): string {
  const column = target.kind === 'system' ? target.column : target.field.physicalColumn;
  return `${ROW_ALIAS}.${quoteIdent(column)}`;
}

function isTextual(target: Target): boolean {
  if (target.kind === 'system') return target.textual;
  const { fieldType } = target.field;
  return (
    fieldType === 'text' ||
    fieldType === 'long_text' ||
    fieldType === 'single_select' ||
    fieldType === 'user'
  );
}

/** Escapes the LIKE metacharacters so a value like `50%` matches literally. */
function likeEscape(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function bindValue(target: Target, filter: Filter, params: Params): string {
  if (target.kind === 'system') {
    // System columns are text or timestamps; bind as-is and let Postgres coerce.
    return params.add(filter.value ?? null);
  }
  return params.add(coerceScalarValueForFilter(target.field, filter.value));
}

/**
 * Filter values go through the same coercion as writes, minus the required-ness check —
 * filtering for "empty" is legitimate on a required field.
 */
function coerceScalarValueForFilter(
  field: FieldMetadata,
  raw: unknown,
): string | number | boolean | null {
  return coerceScalarValue({ ...field, isRequired: false }, raw);
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export function buildFilter(
  collection: CollectionMetadata,
  filter: Filter,
  params: Params,
): string {
  const target = resolveTarget(collection, filter.field);

  if (target.kind === 'field' && !supportsOperator(target.field.fieldType, filter.operator)) {
    throw new InvalidQueryError(
      `Operator "${filter.operator}" is not supported on ${target.field.fieldType} field "${filter.field}"`,
    );
  }

  if (target.kind === 'field' && !hasColumn(target.field)) {
    return buildSidecarFilter(target.field, filter, params);
  }

  const column = columnRef(target);

  switch (filter.operator) {
    case 'is_empty':
      return isTextual(target) ? `(${column} IS NULL OR ${column} = '')` : `${column} IS NULL`;

    case 'is_not_empty':
      return isTextual(target)
        ? `(${column} IS NOT NULL AND ${column} <> '')`
        : `${column} IS NOT NULL`;

    case 'eq': {
      if (filter.value === null || filter.value === undefined) return `${column} IS NULL`;
      return `${column} = ${bindValue(target, filter, params)}`;
    }

    case 'neq': {
      if (filter.value === null || filter.value === undefined) return `${column} IS NOT NULL`;
      // IS DISTINCT FROM so NULL rows are treated as "not equal" rather than dropped.
      return `${column} IS DISTINCT FROM ${bindValue(target, filter, params)}`;
    }

    case 'gt':
      return `${column} > ${bindValue(target, filter, params)}`;
    case 'gte':
      return `${column} >= ${bindValue(target, filter, params)}`;
    case 'lt':
      return `${column} < ${bindValue(target, filter, params)}`;
    case 'lte':
      return `${column} <= ${bindValue(target, filter, params)}`;

    case 'contains': {
      if (typeof filter.value !== 'string') {
        throw new InvalidQueryError('"contains" needs a text value');
      }
      return `${column} ILIKE ${params.add(`%${likeEscape(filter.value)}%`)} ESCAPE '\\'`;
    }

    case 'starts_with': {
      if (typeof filter.value !== 'string') {
        throw new InvalidQueryError('"starts_with" needs a text value');
      }
      return `${column} ILIKE ${params.add(`${likeEscape(filter.value)}%`)} ESCAPE '\\'`;
    }

    case 'in': {
      if (!Array.isArray(filter.value) || filter.value.length === 0) {
        throw new InvalidQueryError('"in" needs a non-empty array of values');
      }
      const values =
        target.kind === 'field'
          ? filter.value.map((entry) => coerceScalarValueForFilter(target.field, entry))
          : filter.value;
      return `${column} = ANY(${params.add(values)})`;
    }

    case 'links_to':
      throw new InvalidQueryError('"links_to" is only valid on a relationship field');

    default: {
      const exhaustive: never = filter.operator;
      throw new InvalidQueryError(`Unsupported operator "${String(exhaustive)}"`);
    }
  }
}

/** Relationship and file values live outside the row, so they filter by EXISTS. */
/**
 * Relationship (`links_to`) and file filters, which live in sidecar tables rather than a
 * column on the row.
 *
 * **Why no workspace predicate appears here.** The junction table belongs to a field on
 * `collection`, which the caller already resolved through a scope, and `SchemaManager`
 * only ever lets a relationship point inside the owning workspace. So the target is
 * reachable by construction and `links_to` cannot be used to probe another workspace's
 * records. That premise is load-bearing: if cross-workspace relationships are ever
 * allowed, this function needs a reachability check before it needs anything else.
 */
function buildSidecarFilter(field: FieldMetadata, filter: Filter, params: Params): string {
  if (field.fieldType === 'relationship') {
    const junction = qualified(DATA_SCHEMA, relationshipTableName(field.id));
    const linked = `SELECT 1 FROM ${junction} j WHERE j.source_record_id = ${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.id)}`;

    switch (filter.operator) {
      case 'links_to': {
        if (typeof filter.value !== 'string' && typeof filter.value !== 'number') {
          throw new InvalidQueryError('"links_to" needs a record id');
        }
        return `EXISTS (${linked} AND j.target_record_id = ${params.add(String(filter.value))})`;
      }
      case 'is_empty':
        return `NOT EXISTS (${linked})`;
      case 'is_not_empty':
        return `EXISTS (${linked})`;
      default:
        throw new InvalidQueryError(
          `Operator "${filter.operator}" is not supported on relationship field "${field.key}"`,
        );
    }
  }

  // file
  const attached = `SELECT 1 FROM core.file_objects fo WHERE fo.field_id = ${params.add(
    field.id,
  )} AND fo.record_id = ${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.id)} AND fo.status = 'uploaded'`;

  switch (filter.operator) {
    case 'is_empty':
      return `NOT EXISTS (${attached})`;
    case 'is_not_empty':
      return `EXISTS (${attached})`;
    default:
      throw new InvalidQueryError(
        `Operator "${filter.operator}" is not supported on file field "${field.key}"`,
      );
  }
}

export function buildWhere(
  collection: CollectionMetadata,
  filters: readonly Filter[],
  match: 'all' | 'any',
  params: Params,
): string {
  if (filters.length === 0) return '';
  const clauses = filters.map((filter) => buildFilter(collection, filter, params));
  return clauses.join(match === 'all' ? ' AND ' : ' OR ');
}

// ---------------------------------------------------------------------------
// Sorting and keyset pagination
// ---------------------------------------------------------------------------

export interface OrderPlan {
  /** The full ORDER BY clause, id tiebreaker included. */
  orderBy: string;
  /** SQL expression for the sort value, so the next cursor can be read off the row. */
  sortExpression: string | null;
  /** Alias the sort value is selected under, when there is one. */
  sortAlias: string | null;
}

const SORT_VALUE_ALIAS = 'sort_key';

export function buildOrder(
  collection: CollectionMetadata,
  sort: Sort | null | undefined,
): OrderPlan {
  const idColumn = `${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.id)}`;

  // Default order is insertion order, which needs no extra sort key at all.
  if (!sort || sort.field === SYSTEM_COLUMNS.id) {
    const direction = sort?.direction === 'desc' ? 'DESC' : 'ASC';
    return { orderBy: `${idColumn} ${direction}`, sortExpression: null, sortAlias: null };
  }

  const target = resolveTarget(collection, sort.field);
  if (target.kind === 'field' && !isSortable(target.field.fieldType)) {
    throw new InvalidQueryError(`Field "${sort.field}" cannot be sorted on`);
  }

  const column = columnRef(target);
  const direction = sort.direction === 'desc' ? 'DESC' : 'ASC';

  // NULLS LAST in both directions. Postgres defaults to LAST for ASC and FIRST for
  // DESC; pinning it keeps the keyset predicate below symmetric and predictable.
  return {
    orderBy: `${column} ${direction} NULLS LAST, ${idColumn} ASC`,
    sortExpression: column,
    sortAlias: SORT_VALUE_ALIAS,
  };
}

/**
 * The "everything after the cursor" predicate.
 *
 * Written out longhand rather than as a row comparison `(a, b) > (c, d)`, because row
 * comparison has no useful NULL semantics and the sort column is very often nullable.
 * With NULLS LAST, rows with a NULL sort value form a final block ordered by id, so
 * there are exactly two cases: still inside the non-null block, or already in the
 * NULL block.
 */
export function buildKeysetPredicate(
  plan: OrderPlan,
  sort: Sort | null | undefined,
  cursorToken: string,
  params: Params,
): string {
  const cursor = decodeCursor(cursorToken);
  const idColumn = `${ROW_ALIAS}.${quoteIdent(SYSTEM_COLUMNS.id)}`;

  if (!plan.sortExpression) {
    const descending = sort?.direction === 'desc';
    return `${idColumn} ${descending ? '<' : '>'} ${params.add(cursor.i)}`;
  }

  const column = plan.sortExpression;
  const lastId = params.add(cursor.i);

  if (cursor.v === null) {
    // Already in the trailing NULL block: only later ids remain.
    return `(${column} IS NULL AND ${idColumn} > ${lastId})`;
  }

  const comparison = sort?.direction === 'desc' ? '<' : '>';
  const lastValue = params.add(cursor.v);

  return (
    `(${column} ${comparison} ${lastValue}` +
    ` OR (${column} = ${lastValue} AND ${idColumn} > ${lastId})` +
    ` OR ${column} IS NULL)`
  );
}

/**
 * Assembles the SELECT for one page of records.
 *
 * `projection` is supplied by the caller rather than being `t.*`, because a few column
 * types need casting on the way out — see `projectionFor` in record-engine.ts.
 */
export function buildListStatement(
  collection: CollectionMetadata,
  query: ListQuery,
  params: Params,
  projection: readonly string[],
): { text: string; plan: OrderPlan } {
  const table = qualified(DATA_SCHEMA, collection.physicalTable);
  const plan = buildOrder(collection, query.sort);

  // The tombstone predicate goes on first and unconditionally.
  //
  // Not appended after the caller's filters, and not optional: every list in the
  // product runs through here, so this one line is what makes a deleted record
  // invisible everywhere at once rather than in each of the places somebody remembered.
  // The trash does not use this builder — it asks for tombstones by name.
  const conditions: string[] = [LIVE_ROWS];

  const where = buildWhere(collection, query.filters, query.match, params);
  // Parenthesised so an `any` match cannot swallow the keyset predicate.
  if (where) conditions.push(`(${where})`);

  if (query.cursor) {
    conditions.push(buildKeysetPredicate(plan, query.sort, query.cursor, params));
  }

  const selected = [
    ...projection,
    // The sort value is read back off the row to build the next cursor, so it is
    // selected as text regardless of the column's own type.
    ...(plan.sortExpression
      ? [`${plan.sortExpression}::text AS ${quoteIdent(SORT_VALUE_ALIAS)}`]
      : []),
  ];

  // One extra row is fetched purely to answer "is there another page" without a
  // second COUNT query over the whole collection.
  const limit = params.add(query.limit + 1);

  const text =
    `SELECT ${selected.join(', ')}` +
    ` FROM ${table} ${ROW_ALIAS}` +
    (conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '') +
    ` ORDER BY ${plan.orderBy}` +
    ` LIMIT ${limit}`;

  return { text, plan };
}

export { SORT_VALUE_ALIAS };
