/**
 * Physical SQL identifiers for the dynamic system of record (plan.md §13, lines 626-651).
 *
 * The rule that makes this whole subsystem safe: **a customer-supplied name is never a
 * SQL identifier.** A collection called `Vehicles` becomes `data.collection_12`; its
 * `Registration` field becomes the column `field_101`. The human names stay metadata in
 * `core.collections.name` / `core.fields.name`, where they travel as bind parameters
 * and can contain anything at all.
 *
 * Every identifier here is therefore derived from a bigint sequence value, and
 * `quoteIdent` re-checks that shape immediately before it reaches a SQL string. That
 * second check is redundant by construction — which is the point. It converts any
 * future mistake (a refactor that threads a user string into one of these builders)
 * from a SQL injection into a 500.
 *
 * Why not `format('%I')` server-side, as `@bmscore/tenant-db`'s `executeFormatted`
 * does? That helper exists for provisioning, where the values are operator config and
 * the extra round trip is free. Record CRUD is the hot path and also needs identifiers
 * inside `SELECT`s that return rows, which `executeFormatted` cannot do. A validated
 * allowlist plus double quoting is exactly as safe for identifiers we generate
 * ourselves, and keeps one mechanism instead of two.
 */
import { UnsafeIdentifierError } from './errors.js';

/** Postgres truncates identifiers at 63 bytes; ours are far shorter, but be explicit. */
const MAX_IDENTIFIER_LENGTH = 63;

/**
 * Deliberately narrower than Postgres allows: lowercase ASCII, digits and underscore,
 * starting with a letter. Every identifier this package generates fits, so anything
 * that does not is a bug rather than an exotic-but-valid name.
 */
const SAFE_IDENTIFIER = /^[a-z][a-z0-9_]*$/;

export const DATA_SCHEMA = 'data';
export const CORE_SCHEMA = 'core';

/** Fixed system columns present on every generated collection table. */
export const SYSTEM_COLUMNS = {
  id: 'id',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  createdBy: 'created_by',
  updatedBy: 'updated_by',
} as const;

export type SystemColumn = (typeof SYSTEM_COLUMNS)[keyof typeof SYSTEM_COLUMNS];

export function isSystemColumn(name: string): name is SystemColumn {
  return (Object.values(SYSTEM_COLUMNS) as string[]).includes(name);
}

export function assertSafeIdentifier(identifier: string): string {
  if (
    identifier.length === 0 ||
    identifier.length > MAX_IDENTIFIER_LENGTH ||
    !SAFE_IDENTIFIER.test(identifier)
  ) {
    throw new UnsafeIdentifierError(identifier);
  }
  return identifier;
}

/** Validates, then double-quotes for interpolation into SQL. */
export function quoteIdent(identifier: string): string {
  return `"${assertSafeIdentifier(identifier)}"`;
}

/** `data.collection_12` — schema-qualified and quoted. */
export function qualified(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

function assertPositiveId(id: number, label: string): number {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new UnsafeIdentifierError(`${label}:${String(id)}`);
  }
  return id;
}

/** Physical table backing a collection, e.g. `collection_12`. */
export function collectionTableName(collectionId: number): string {
  return `collection_${String(assertPositiveId(collectionId, 'collectionId'))}`;
}

/** Physical column backing a scalar field, e.g. `field_101`. */
export function fieldColumnName(fieldId: number): string {
  return `field_${String(assertPositiveId(fieldId, 'fieldId'))}`;
}

/**
 * Junction table backing one relationship field, e.g. `rel_107`.
 *
 * Relationships are many-to-many, so a relationship field owns a table rather than a
 * column. `core.fields.physical_column` still records this name — it is the field's
 * physical home, just not a literal column. See field-types.ts.
 */
export function relationshipTableName(fieldId: number): string {
  return `rel_${String(assertPositiveId(fieldId, 'fieldId'))}`;
}

/**
 * File fields have no physical storage of their own at all: their values are rows in
 * `core.file_objects` matching the field and record. The name is recorded only so
 * `core.fields.physical_column` stays NOT NULL and self-describing.
 */
export function filePlaceholderName(fieldId: number): string {
  return `file_${String(assertPositiveId(fieldId, 'fieldId'))}`;
}

export function uniqueIndexName(collectionId: number, fieldId: number): string {
  return `uq_c${String(assertPositiveId(collectionId, 'collectionId'))}_f${String(
    assertPositiveId(fieldId, 'fieldId'),
  )}`;
}

export function relationshipTargetIndexName(fieldId: number): string {
  return `ix_rel_${String(assertPositiveId(fieldId, 'fieldId'))}_target`;
}

/**
 * Slugifies a display name into a stable, URL-safe key.
 *
 * The key is *not* a SQL identifier — it is stored and matched as a bind parameter, and
 * appears in API paths like `/collections/work_orders`. Slugifying is about giving
 * people readable URLs, not about safety; safety comes from the generated identifiers
 * above. Uniqueness is settled by the caller against existing keys.
 */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    // Strip combining marks so "Réf" and "Ref" slugify alike.
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);

  // Names made entirely of punctuation or non-Latin script slugify to nothing; they
  // still need a key, and the caller's uniqueness pass will number it.
  return slug.length > 0 ? slug : 'item';
}

/** Picks a key not already taken, appending `_2`, `_3`, … as needed. */
export function uniqueKey(desired: string, taken: ReadonlySet<string>): string {
  if (!taken.has(desired)) return desired;
  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${desired}_${String(suffix)}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error(`Could not derive a unique key from "${desired}"`);
}
