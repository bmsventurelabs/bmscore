/**
 * The rules `csv.ts` exists to keep. Written before the importer, because the whole
 * argument for hand-rolling a parser is that these are enumerable and pinned.
 *
 * Every case here is one somebody has shipped a bug over: a comma inside an address, a
 * quote inside a company name, a newline inside a note, and Excel's BOM.
 */
import { describe, expect, it } from 'vitest';
import { parseCsv, toCsv, toCsvRow } from './csv.js';

describe('toCsvRow', () => {
  it('leaves ordinary values alone', () => {
    expect(toCsvRow(['a', 1, true])).toBe('a,1,true');
  });

  it('quotes anything containing a comma, a quote or a newline', () => {
    expect(toCsvRow(['12 Long St, Cape Town'])).toBe('"12 Long St, Cape Town"');
    expect(toCsvRow(['say "hi"'])).toBe('"say ""hi"""');
    expect(toCsvRow(['line one\nline two'])).toBe('"line one\nline two"');
  });

  it('writes an empty field for null and undefined, not the text', () => {
    // "null" in a CSV column is indistinguishable from somebody's actual data.
    expect(toCsvRow([null, undefined, ''])).toBe(',,');
  });
});

describe('parseCsv', () => {
  it('round-trips everything the writer quotes', () => {
    const values = ['plain', '12 Long St, Cape Town', 'say "hi"', 'line one\nline two', ''];
    expect(parseCsv(toCsv([values]))[0]).toEqual(values);
  });

  it('handles both line endings, including inside a quoted field', () => {
    expect(parseCsv('a,b\r\nc,d')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(parseCsv('a,b\nc,d')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    // The case a split-on-newline parser gets wrong.
    expect(parseCsv('"one\r\ntwo",b')).toEqual([['one\r\ntwo', 'b']]);
  });

  it('does not produce an extra row for a trailing newline', () => {
    expect(parseCsv('a,b\n')).toEqual([['a', 'b']]);
    expect(parseCsv('a,b\r\n')).toEqual([['a', 'b']]);
  });

  it('strips a leading BOM, so the first header matches its own name', () => {
    // Excel writes one. Left in, the first header carries an invisible character, never
    // equals `name`, and the column silently fails to map. Written as an escape rather
    // than a literal so it is visible in the source.
    const parsed = parseCsv('\ufeffname,email\nAyanda,a@example.test');
    expect(parsed[0]).toEqual(['name', 'email']);
  });

  it('keeps empty fields rather than collapsing them', () => {
    expect(parseCsv('a,,c')).toEqual([['a', '', 'c']]);
    expect(parseCsv(',,')).toEqual([['', '', '']]);
  });

  it('returns ragged rows as they are', () => {
    // Padding here would silently shift a column; the caller can report the row number.
    expect(parseCsv('a,b,c\n1,2')).toEqual([
      ['a', 'b', 'c'],
      ['1', '2'],
    ]);
  });

  it('reads an empty document as no rows', () => {
    expect(parseCsv('')).toEqual([]);
  });

  it('does not infer types', () => {
    // A part number with a leading zero must survive. Coercion happens later, against
    // the field's declared type.
    expect(parseCsv('0123,TRUE,')[0]).toEqual(['0123', 'TRUE', '']);
  });
});
