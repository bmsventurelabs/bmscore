/**
 * Reference resolution and condition evaluation.
 *
 * This is the whole of the "expression" support a workflow gets, and it is intentionally
 * tiny: a dotted path lookup into previously produced step results, plus a fixed set of
 * comparison operators. There is no parser, no arithmetic and no way to express a call.
 *
 * That ceiling is the design (plan.md line 1327 and §55 line 2123). A workflow author
 * gets exactly the power to say "the record the trigger was about" and "is this field
 * equal to that value" — and nothing that would need sandboxing.
 */
import type { RecordValues } from '@bmscore/records';
import type { Condition, RefOrLiteral } from './definition.js';

/** Everything a running workflow knows: the trigger, plus each finished step's output. */
export interface ResolutionScope {
  trigger: unknown;
  results: Record<string, unknown>;
}

/**
 * Walks a dotted path. Array indices are ordinary segments: `records.0.id`.
 *
 * A path that does not resolve yields `undefined` rather than throwing. A workflow that
 * reaches for a step's output before that step has run is an authoring mistake, but it
 * should surface as an empty value in one step, not as a crash that abandons a run
 * halfway through a business process.
 */
export function readPath(scope: ResolutionScope, path: string): unknown {
  const [head, ...rest] = path.split('.');
  if (!head) return undefined;

  let current: unknown = head === 'trigger' ? scope.trigger : scope.results[head];

  for (const segment of rest) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isInteger(index) ? current[index] : undefined;
      continue;
    }
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }

  return current;
}

export function isRef(value: unknown): value is { $ref: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { $ref?: unknown }).$ref === 'string'
  );
}

export function resolveValue(value: RefOrLiteral, scope: ResolutionScope): unknown {
  return isRef(value) ? readPath(scope, value.$ref) : value;
}

/** Resolves a whole `values` map into something RecordEngine can be handed. */
export function resolveValues(
  values: Record<string, RefOrLiteral>,
  scope: ResolutionScope,
): RecordValues {
  const out: RecordValues = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = toRecordValue(resolveValue(value, scope), key);
  }
  return out;
}

/**
 * Narrows a resolved reference to a value a field can actually hold.
 *
 * A `$ref` can land on anything — including a whole record object, when an author points
 * at `step_1` instead of `step_1.id`. Coercing that to `"[object Object]"` and writing it
 * to a text column would be the worst outcome: the workflow would appear to succeed and
 * the data would be nonsense. It throws instead, naming the field.
 *
 * Arrays pass through as string ids, which is the shape a relationship field takes.
 */
export function toRecordValue(
  value: unknown,
  fieldKey: string,
): string | number | boolean | string[] | null {
  if (value === null || value === undefined) return null;

  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') {
    return value as string | number | boolean;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (entry !== null && typeof entry === 'object' && 'id' in entry) {
        return String((entry as { id: unknown }).id);
      }
      return String(entry);
    });
  }

  throw new Error(
    `Cannot write a ${kind === 'object' ? 'record or object' : kind} to field "${fieldKey}". ` +
      `Point the reference at a single value, such as "${fieldKey}.id", rather than a whole step result.`,
  );
}

/**
 * Evaluates a condition (plan.md §31's `Condition` step).
 *
 * Comparisons are deliberately conservative. Ordering operators require both sides to be
 * genuinely comparable — two numbers, or two dates — and return false otherwise rather
 * than falling back to JavaScript's coercion rules, where `"10" < "9"` is true and a
 * workflow would take the wrong branch on data that merely looked numeric.
 */
export function evaluateCondition(condition: Condition, scope: ResolutionScope): boolean {
  const left = resolveValue(condition.left, scope);

  switch (condition.op) {
    case 'is_empty':
      return isEmpty(left);
    case 'is_not_empty':
      return !isEmpty(left);
    default:
      break;
  }

  const right = resolveValue(condition.right ?? null, scope);

  switch (condition.op) {
    case 'eq':
      return looseEquals(left, right);
    case 'neq':
      return !looseEquals(left, right);
    case 'contains':
      return String(left ?? '')
        .toLowerCase()
        .includes(String(right ?? '').toLowerCase());
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = comparable(left);
      const b = comparable(right);
      if (a === undefined || b === undefined) return false;
      if (condition.op === 'gt') return a > b;
      if (condition.op === 'gte') return a >= b;
      if (condition.op === 'lt') return a < b;
      return a <= b;
    }
    default:
      return false;
  }
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/**
 * Equality across the JSON boundary.
 *
 * A record's number field arrives as a number and a workflow author typed `"5"` into a
 * form, so comparing a number to its own decimal string has to succeed. Beyond that
 * single accommodation the comparison is strict — notably, `null` never equals `0` or
 * `""`, which is where loose `==` would go wrong.
 */
function looseEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === 'number' && typeof b === 'string') return String(a) === b.trim();
  if (typeof a === 'string' && typeof b === 'number') return a.trim() === String(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') return false;
  return false;
}

/** Numbers and ISO dates are orderable; nothing else is. */
function comparable(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;

  const trimmed = value.trim();
  if (trimmed === '') return undefined;

  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);

  const time = Date.parse(trimmed);
  return Number.isNaN(time) ? undefined : time;
}
