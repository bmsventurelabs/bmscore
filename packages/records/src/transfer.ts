/**
 * Import and export.
 *
 * ## Import goes through `RecordEngine`, never around it
 *
 * The tempting shortcut is a bulk `INSERT` built from the parsed rows. It would be
 * faster and it would bypass every guarantee the platform has: per-field type coercion,
 * required-field checks, unique-index translation into a readable error, the audit
 * event, and the outbox event that fires automations. An import that skipped those
 * would be a way to put values in a table that a normal write could not — which is the
 * same class of hole as letting a caller name a SQL identifier.
 *
 * So an import is *N* ordinary creates. It is slower, it is bounded by `MAX_IMPORT_ROWS`,
 * and it is the only version that cannot produce a row the rest of the system rejects.
 *
 * **One consequence worth knowing before importing a thousand rows:** every created
 * record stages an outbox event, so any automation with a `record.created` trigger runs
 * for each one. That is correct — an imported record *was* created — and it is the kind
 * of thing that should be said out loud rather than discovered from a bill.
 *
 * ## Export is a projection, not a dump
 *
 * Relationships export as their linked labels and files as their names, because a CSV
 * holding internal ids is a CSV nobody can read and nobody can re-import. The JSON form
 * keeps ids as well, because it is the form Stage 12's data export uses and a person
 * exercising a subject-access request is owed the whole record.
 */
import { parseCsv, toCsv } from './csv.js';
import { coerceScalarValue, hasColumn } from './field-types.js';
import type {
  CollectionMetadata,
  FieldMetadata,
  LinkedRecord,
  AttachedFile,
  RecordValues,
  RecordView,
} from './types.js';

/**
 * The ceiling on one import.
 *
 * Not a performance number — it is the point past which a synchronous HTTP request is
 * the wrong shape and the work belongs on the queue. Chosen so the honest failure is
 * "that is too many rows, split the file" rather than a request that dies at a proxy
 * timeout halfway through, having written half the rows and told nobody which half.
 */
export const MAX_IMPORT_ROWS = 1_000;

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** How a value reads in a spreadsheet. */
function toCell(field: FieldMetadata, value: unknown): string {
  if (value === null || value === undefined) return '';

  if (field.fieldType === 'relationship') {
    // Labels, not ids. A CSV of `47;112` is one nobody can check and nobody can
    // re-import; the label is what a person recognises.
    return (value as LinkedRecord[]).map((link) => link.label ?? link.id).join('; ');
  }

  if (field.fieldType === 'file') {
    return (value as AttachedFile[]).map((file) => file.file_name).join('; ');
  }

  return String(value);
}

export interface ExportOptions {
  /** Include `id`, `created_at` and the rest. Off for a file meant to be edited and re-imported. */
  includeSystemColumns?: boolean;
}

export function recordsToCsv(
  collection: CollectionMetadata,
  records: readonly RecordView[],
  options: ExportOptions = {},
): string {
  const fields = collection.fields;
  const system = options.includeSystemColumns === true;

  const header = [
    ...(system ? ['id', 'created_at', 'updated_at', 'created_by', 'updated_by'] : []),
    ...fields.map((field) => field.name),
  ];

  const rows = records.map((record) => [
    ...(system
      ? [record.id, record.created_at, record.updated_at, record.created_by, record.updated_by]
      : []),
    ...fields.map((field) => toCell(field, record.fields[field.key])),
  ]);

  return toCsv([header, ...rows]);
}

/**
 * The JSON form — the whole record, ids included.
 *
 * Used by the organisation-wide export, which Stage 12's subject-access request rides
 * on: somebody exercising that right is owed everything held about them, not a
 * spreadsheet-friendly subset of it.
 */
export function recordsToJson(
  collection: CollectionMetadata,
  records: readonly RecordView[],
): unknown {
  return {
    collection: {
      key: collection.key,
      name: collection.name,
      fields: collection.fields.map((field) => ({
        key: field.key,
        name: field.name,
        type: field.fieldType,
      })),
    },
    records,
  };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export interface ImportColumn {
  /** The header as it appears in the file. */
  header: string;
  /** The field it maps to, or `null` to ignore this column. */
  fieldKey: string | null;
}

export interface ImportPlan {
  columns: ImportColumn[];
  /** Parsed rows, header excluded. */
  rows: string[][];
  /** Problems found without writing anything. */
  problems: ImportProblem[];
}

export interface ImportProblem {
  /** 1-based, counting the header as row 1, so it matches what a spreadsheet shows. */
  row: number;
  column?: string;
  message: string;
}

/**
 * Matches headers to fields by name, then by key, case- and space-insensitively.
 *
 * Deliberately forgiving in *matching* and strict in *values*. A header of "Serial
 * Number" should find the field called "Serial number" — nobody types a header to match
 * a slug — while the cell underneath it still has to survive `coerceScalarValue`.
 *
 * A column that matches nothing is mapped to `null` rather than rejected. Files come
 * with columns the platform does not model, and refusing the whole import over an
 * unrecognised "Notes for Ops" column would be useless behaviour.
 */
export function planImport(collection: CollectionMetadata, csv: string): ImportPlan {
  const parsed = parseCsv(csv);
  const header = parsed[0] ?? [];
  const rows = parsed.slice(1);
  const problems: ImportProblem[] = [];

  const normalise = (value: string) => value.trim().toLowerCase().replace(/[\s_-]+/g, '');
  const byName = new Map<string, FieldMetadata>();
  for (const field of collection.fields) {
    if (!isImportable(field)) continue;
    byName.set(normalise(field.name), field);
    byName.set(normalise(field.key), field);
  }

  const columns: ImportColumn[] = header.map((raw) => {
    const field = byName.get(normalise(raw));
    return { header: raw, fieldKey: field?.key ?? null };
  });

  if (rows.length > MAX_IMPORT_ROWS) {
    problems.push({
      row: 0,
      message: `That file has ${String(rows.length)} rows. The most that can be imported at once is ${String(MAX_IMPORT_ROWS)} — split it and import in parts.`,
    });
  }

  if (columns.every((column) => column.fieldKey === null)) {
    problems.push({
      row: 1,
      message:
        'None of the headers match a field in this table. Check the first row is a header row.',
    });
  }

  // Everything below is a *dry run*: the same coercion an ordinary write does, reported
  // rather than applied, so a person sees every bad cell at once instead of one per
  // failed attempt.
  rows.forEach((row, index) => {
    if (row.length !== header.length) {
      problems.push({
        row: index + 2,
        message: `${String(row.length)} values for ${String(header.length)} columns.`,
      });
      return;
    }

    columns.forEach((column, columnIndex) => {
      if (column.fieldKey === null) return;
      const field = collection.fields.find((candidate) => candidate.key === column.fieldKey);
      if (!field) return;

      const raw = row[columnIndex] ?? '';
      if (raw === '') {
        if (field.isRequired) {
          problems.push({
            row: index + 2,
            column: column.header,
            message: `${field.name} is required.`,
          });
        }
        return;
      }

      try {
        coerceScalarValue(field, raw);
      } catch (error) {
        problems.push({
          row: index + 2,
          column: column.header,
          message: error instanceof Error ? error.message : 'Not a valid value.',
        });
      }
    });
  });

  return { columns, rows, problems };
}

/**
 * Turns one parsed row into the values an ordinary create takes.
 *
 * An empty cell is **omitted**, not sent as `null`. CSV cannot tell "" apart from a
 * missing value — both are `,,` — so treating it as an explicit null would make an
 * import silently clear columns the file said nothing about.
 */
export function rowToValues(
  columns: readonly ImportColumn[],
  row: readonly string[],
): RecordValues {
  const values: Record<string, string> = {};

  columns.forEach((column, index) => {
    if (column.fieldKey === null) return;
    const raw = row[index];
    if (raw === undefined || raw === '') return;
    values[column.fieldKey] = raw;
  });

  return values as RecordValues;
}

/**
 * Which fields an import may write.
 *
 * Relationships and files are excluded: a link is a record id and a file is an uploaded
 * object, neither of which a spreadsheet cell can name unambiguously. Resolving "Acme
 * Ltd" to a record id needs a rule for what happens when two records share a label, and
 * inventing one silently is how an import attaches half a customer's orders to the wrong
 * account.
 */
function isImportable(field: FieldMetadata): boolean {
  return hasColumn(field);
}
