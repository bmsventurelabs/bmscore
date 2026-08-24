import { describe, expect, it } from 'vitest';
import {
  formatFieldValue,
  operatorsFor,
  parseChoices,
  parseFieldRows,
  parseRecordValues,
  queryFromParams,
} from './field-form';
import type { FieldView } from './server/api';

function field(overrides: Partial<FieldView> & Pick<FieldView, 'key' | 'type'>): FieldView {
  return {
    name: overrides.key,
    required: false,
    unique: false,
    options: {},
    related_collection: null,
    position: 0,
    ...overrides,
  };
}

const fields: FieldView[] = [
  field({ key: 'registration', type: 'text' }),
  field({ key: 'mileage', type: 'number' }),
  field({ key: 'roadworthy', type: 'boolean' }),
  field({ key: 'last_service', type: 'date' }),
  field({ key: 'inspected_at', type: 'datetime' }),
  field({ key: 'assigned', type: 'relationship', related_collection: 'technicians' }),
  field({ key: 'photos', type: 'file' }),
];

function formOf(entries: [string, string][]): FormData {
  const form = new FormData();
  for (const [key, value] of entries) form.append(key, value);
  return form;
}

describe('parseFieldRows', () => {
  it('reads a row per field', () => {
    const rows = parseFieldRows(
      formOf([
        ['field.0.name', 'Registration'],
        ['field.0.type', 'text'],
        ['field.1.name', 'Mileage'],
        ['field.1.type', 'number'],
        ['field.1.required', 'on'],
      ]),
    );

    expect(rows).toEqual([
      { name: 'Registration', type: 'text', required: false, unique: false },
      { name: 'Mileage', type: 'number', required: true, unique: false },
    ]);
  });

  /** The "remove row" control deletes a row without renumbering the ones after it. */
  it('tolerates gaps in the indices and orders numerically', () => {
    const rows = parseFieldRows(
      formOf([
        ['field.10.name', 'Tenth'],
        ['field.10.type', 'text'],
        ['field.2.name', 'Second'],
        ['field.2.type', 'text'],
      ]),
    );
    expect(rows.map((row) => row.name)).toEqual(['Second', 'Tenth']);
  });

  it('skips blank rows rather than failing on them', () => {
    const rows = parseFieldRows(
      formOf([
        ['field.0.name', ''],
        ['field.0.type', 'text'],
      ]),
    );
    expect(rows).toEqual([]);
  });

  it('rejects an unknown type', () => {
    expect(() =>
      parseFieldRows(
        formOf([
          ['field.0.name', 'Weird'],
          ['field.0.type', 'formula'],
        ]),
      ),
    ).toThrow(/unknown field type/);
  });

  it('requires choices for a single select', () => {
    expect(() =>
      parseFieldRows(
        formOf([
          ['field.0.name', 'Status'],
          ['field.0.type', 'single_select'],
          ['field.0.choices', '   '],
        ]),
      ),
    ).toThrow(/at least one choice/);
  });

  it('requires a target for a relationship', () => {
    expect(() =>
      parseFieldRows(
        formOf([
          ['field.0.name', 'Assigned'],
          ['field.0.type', 'relationship'],
        ]),
      ),
    ).toThrow(/target collection/);
  });

  it('parses choices, trimming and de-duplicating', () => {
    expect(parseChoices(' active, in repair ,active\nretired ')).toEqual([
      'active',
      'in repair',
      'retired',
    ]);
  });
});

describe('parseRecordValues', () => {
  it('sends real JSON types, not strings', () => {
    const values = parseRecordValues(
      formOf([
        ['value.registration', 'CA 123-456'],
        ['value.mileage', '120500.75'],
        ['value.last_service', '2025-03-01'],
      ]),
      fields,
    );

    expect(values).toEqual({
      registration: 'CA 123-456',
      mileage: 120500.75,
      last_service: '2025-03-01',
    });
  });

  /** Only what the form actually contained — a partial form is a partial update. */
  it('omits fields the form did not include', () => {
    const values = parseRecordValues(formOf([['value.mileage', '10']]), fields);
    expect(Object.keys(values)).toEqual(['mileage']);
  });

  it('treats an empty scalar as clearing the field', () => {
    expect(parseRecordValues(formOf([['value.mileage', '']]), fields)).toEqual({ mileage: null });
    expect(parseRecordValues(formOf([['value.registration', '']]), fields)).toEqual({
      registration: null,
    });
  });

  /**
   * An unticked checkbox posts nothing, so the drawer emits a hidden "false" first and
   * the checkbox's "true" second. The last value must win, or ticking a box would be
   * silently ignored.
   */
  it('resolves the hidden-input checkbox pair to the last value', () => {
    expect(
      parseRecordValues(
        formOf([
          ['value.roadworthy', 'false'],
          ['value.roadworthy', 'true'],
        ]),
        fields,
      ),
    ).toEqual({ roadworthy: true });

    expect(parseRecordValues(formOf([['value.roadworthy', 'false']]), fields)).toEqual({
      roadworthy: false,
    });
  });

  it('collects every selected link', () => {
    const values = parseRecordValues(
      formOf([
        ['value.assigned', '3'],
        ['value.assigned', '7'],
      ]),
      fields,
    );
    expect(values).toEqual({ assigned: ['3', '7'] });
  });

  it('converts a local datetime to an absolute instant', () => {
    const values = parseRecordValues(formOf([['value.inspected_at', '2025-03-01T08:30']]), fields);
    expect(values['inspected_at']).toBe(new Date('2025-03-01T08:30').toISOString());
  });

  /** Files go through the upload endpoints; the record write must not carry them. */
  it('never sends file fields', () => {
    const values = parseRecordValues(
      formOf([
        ['value.photos', '9'],
        ['value.registration', 'CA 1'],
      ]),
      fields,
    );
    expect(values).toEqual({ registration: 'CA 1' });
  });
});

describe('queryFromParams', () => {
  it('builds a filter from the url', () => {
    const query = queryFromParams(new URLSearchParams('f=registration&op=contains&v=CA'), fields);
    expect(query.filters).toEqual([{ field: 'registration', operator: 'contains', value: 'CA' }]);
  });

  it('omits the value for operators that take none', () => {
    const query = queryFromParams(new URLSearchParams('f=registration&op=is_empty'), fields);
    expect(query.filters).toEqual([{ field: 'registration', operator: 'is_empty' }]);
  });

  /** A hand-edited URL must not reach the API as a filter on a field that isn't there. */
  it('drops a filter naming an unknown field', () => {
    const query = queryFromParams(new URLSearchParams('f=nonsense&op=eq&v=x'), fields);
    expect(query.filters).toEqual([]);
  });

  it('reads sort and cursor', () => {
    const query = queryFromParams(new URLSearchParams('sort=mileage&dir=desc&cursor=abc'), fields);
    expect(query.sort).toEqual({ field: 'mileage', direction: 'desc' });
    expect(query.cursor).toBe('abc');
  });

  it('allows sorting on the system timestamps', () => {
    expect(queryFromParams(new URLSearchParams('sort=created_at'), fields).sort).toEqual({
      field: 'created_at',
      direction: 'asc',
    });
  });

  it('ignores an unknown sort field', () => {
    expect(queryFromParams(new URLSearchParams('sort=nonsense'), fields).sort).toBeNull();
  });
});

describe('display helpers', () => {
  it('formats each type for the grid', () => {
    expect(formatFieldValue(fields[2]!, true)).toBe('Yes');
    expect(formatFieldValue(fields[2]!, false)).toBe('No');
    expect(formatFieldValue(fields[0]!, null)).toBe('');
    expect(
      formatFieldValue(fields[5]!, [
        { id: '1', label: 'Ann' },
        { id: '2', label: 'Bo' },
      ]),
    ).toBe('Ann, Bo');
  });

  it('falls back to the id when a linked record has no label', () => {
    expect(formatFieldValue(fields[5]!, [{ id: '4', label: null }])).toBe('#4');
  });

  it('offers only operators the API accepts for the type', () => {
    expect(operatorsFor('relationship').map((entry) => entry.value)).toEqual([
      'links_to',
      'is_empty',
      'is_not_empty',
    ]);
    expect(operatorsFor('number').map((entry) => entry.value)).not.toContain('contains');
    expect(operatorsFor('file').map((entry) => entry.value)).toEqual(['is_empty', 'is_not_empty']);
  });
});
