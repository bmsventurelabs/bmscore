/**
 * CSV, both directions. RFC 4180 with the deviations real files actually have.
 *
 * ## Why this is written rather than installed
 *
 * Not on principle — this repository installs libraries freely where they earn it. The
 * calculation here is specific: parsing is about seventy lines, the failure modes are
 * few and completely enumerable, and the alternative pulls a dependency tree into
 * `apps/api`, `apps/worker` and `apps/provisioning-task` alike. Seventy lines *with the
 * test file beside them* is a smaller liability than a transitive tree in three images.
 *
 * That trade only holds while the tests hold, so they are not optional. Every rule below
 * has one, because "CSV is just split on commas" is the belief this file exists to
 * prevent somebody acting on:
 *
 *   - A field containing a comma, a quote or a newline **must** be quoted.
 *   - A quote inside a quoted field is escaped by doubling it: `""`.
 *   - Line endings may be `\n` or `\r\n`, and a quoted field may contain either.
 *   - A leading UTF-8 BOM is stripped. Excel writes one; nothing else expects it, and
 *     leaving it makes the first column's header not match its own name.
 *   - A trailing newline produces no extra row.
 *
 * ## What it deliberately does not do
 *
 * No type inference. A CSV cell is a string, and guessing that `0123` is a number or
 * that `TRUE` is a boolean is how leading zeros are lost from part numbers. Coercion
 * happens later against the *field's declared type*, by the same `coerceScalarValue` an
 * API write goes through — so an import cannot put a value in a column that a normal
 * write could not.
 */

/** Anything that must be quoted, per RFC 4180 plus the CR that Windows adds. */
const NEEDS_QUOTING = /[",\r\n]/;

/**
 * One row as CSV. `null` and `undefined` become an empty field, not the text "null".
 *
 * The distinction between an empty string and a missing value is genuinely not
 * expressible in CSV — both are `,,` — which is a fact about the format rather than a
 * shortcoming here, and is why the importer treats an empty cell as "leave it alone"
 * rather than "set it to empty".
 */
export function toCsvRow(values: readonly (string | number | boolean | null | undefined)[]): string {
  return values
    .map((value) => {
      if (value === null || value === undefined) return '';
      const text = String(value);
      if (!NEEDS_QUOTING.test(text)) return text;
      return `"${text.replace(/"/g, '""')}"`;
    })
    .join(',');
}

/** A whole file. Rows are joined with `\r\n`, which is what RFC 4180 specifies. */
export function toCsv(rows: readonly (readonly (string | number | boolean | null | undefined)[])[]): string {
  return rows.map((row) => toCsvRow(row)).join('\r\n');
}

/**
 * Parses a CSV document into rows of strings.
 *
 * A character-at-a-time state machine rather than a regular expression or a split. Both
 * of those are shorter and both are wrong the moment a field contains a newline, which
 * is exactly what a long_text column exported and re-imported will contain.
 *
 * Ragged rows are returned as they are, not padded or truncated. The caller knows how
 * many columns it asked for and can say "row 12 has 3 values for 5 columns", which is a
 * better error than a silently shifted field.
 */
export function parseCsv(input: string): string[][] {
  // Excel writes a BOM. Left in place it becomes part of the first header's name, and
  // the column silently fails to match the field it is obviously meant to be.
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let started = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;

    if (quoted) {
      if (char === '"') {
        // A doubled quote is a literal quote; a single one ends the field.
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"' && field.length === 0) {
      quoted = true;
      started = true;
      continue;
    }

    if (char === ',') {
      row.push(field);
      field = '';
      started = true;
      continue;
    }

    if (char === '\r') {
      // Swallowed; the `\n` that follows ends the row. A lone `\r` — old Mac line
      // endings — also ends it, which is why the check below does not require the `\n`.
      if (text[index + 1] === '\n') index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      started = false;
      continue;
    }

    if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      started = false;
      continue;
    }

    field += char;
    started = true;
  }

  // A trailing newline leaves nothing pending and must not produce an empty final row.
  if (started || field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}
