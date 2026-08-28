import { describe, expect, it } from 'vitest';
import { LIVE_ROWS, Params, buildListStatement, buildWhere } from './query-builder.js';
import { InvalidQueryError } from './errors.js';
import type { CollectionMetadata, FieldMetadata, ListQuery } from './types.js';

function field(
  overrides: Partial<FieldMetadata> & Pick<FieldMetadata, 'id' | 'key' | 'fieldType'>,
): FieldMetadata {
  return {
    collectionId: 1,
    name: overrides.key,
    physicalColumn:
      overrides.fieldType === 'relationship'
        ? `rel_${String(overrides.id)}`
        : overrides.fieldType === 'file'
          ? `file_${String(overrides.id)}`
          : `field_${String(overrides.id)}`,
    isRequired: false,
    isUnique: false,
    options: {},
    relatedCollectionId: overrides.fieldType === 'relationship' ? 2 : null,
    position: 0,
    ...overrides,
  };
}

const collection: CollectionMetadata = {
  id: 1,
  key: 'vehicles',
  name: 'Vehicles',
  description: null,
  physicalTable: 'collection_1',
  isSystem: false,
  fields: [
    field({ id: 101, key: 'registration', fieldType: 'text' }),
    field({ id: 102, key: 'mileage', fieldType: 'number' }),
    field({
      id: 103,
      key: 'status',
      fieldType: 'single_select',
      options: { choices: ['ok', 'broken'] },
    }),
    field({ id: 104, key: 'technicians', fieldType: 'relationship' }),
    field({ id: 105, key: 'photos', fieldType: 'file' }),
  ],
};

const baseQuery: ListQuery = {
  filters: [],
  match: 'all',
  sort: null,
  limit: 50,
  cursor: null,
};

describe('filters', () => {
  it('binds every value rather than inlining it', () => {
    const params = new Params();
    const sql = buildWhere(
      collection,
      [{ field: 'registration', operator: 'eq', value: "'; DROP TABLE data.collection_1; --" }],
      'all',
      params,
    );

    expect(sql).toBe('t."field_101" = $1');
    expect(params.all).toEqual(["'; DROP TABLE data.collection_1; --"]);
  });

  it('escapes LIKE metacharacters so they match literally', () => {
    const params = new Params();
    const sql = buildWhere(
      collection,
      [{ field: 'registration', operator: 'contains', value: '50%_x' }],
      'all',
      params,
    );

    expect(sql).toBe(`t."field_101" ILIKE $1 ESCAPE '\\'`);
    expect(params.all).toEqual(['%50\\%\\_x%']);
  });

  it('treats neq as IS DISTINCT FROM so null rows are not silently dropped', () => {
    const params = new Params();
    expect(
      buildWhere(collection, [{ field: 'status', operator: 'neq', value: 'ok' }], 'all', params),
    ).toBe('t."field_103" IS DISTINCT FROM $1');
  });

  it('coerces numeric filter values', () => {
    const params = new Params();
    buildWhere(collection, [{ field: 'mileage', operator: 'gte', value: '1000' }], 'all', params);
    expect(params.all).toEqual([1000]);
  });

  it('validates single_select values against the configured choices', () => {
    const params = new Params();
    expect(() =>
      buildWhere(
        collection,
        [{ field: 'status', operator: 'eq', value: 'nonsense' }],
        'all',
        params,
      ),
    ).toThrow(/not one of the configured choices/);
  });

  it('rejects filters on unknown fields', () => {
    expect(() =>
      buildWhere(collection, [{ field: 'nope', operator: 'eq', value: 'x' }], 'all', new Params()),
    ).toThrow(InvalidQueryError);
  });

  it('rejects operators a field type does not support', () => {
    expect(() =>
      buildWhere(
        collection,
        [{ field: 'mileage', operator: 'contains', value: 'x' }],
        'all',
        new Params(),
      ),
    ).toThrow(InvalidQueryError);
  });

  it('resolves relationship filters through the junction table', () => {
    const params = new Params();
    const sql = buildWhere(
      collection,
      [{ field: 'technicians', operator: 'links_to', value: '9' }],
      'all',
      params,
    );

    expect(sql).toContain('EXISTS');
    expect(sql).toContain('"data"."rel_104"');
    expect(params.all).toEqual(['9']);
  });

  it('resolves file emptiness through core.file_objects', () => {
    const params = new Params();
    const sql = buildWhere(collection, [{ field: 'photos', operator: 'is_empty' }], 'all', params);

    expect(sql).toContain('NOT EXISTS');
    expect(sql).toContain('core.file_objects');
    expect(params.all).toEqual([105]);
  });

  it('treats empty text as empty for is_empty', () => {
    const sql = buildWhere(
      collection,
      [{ field: 'registration', operator: 'is_empty' }],
      'all',
      new Params(),
    );
    expect(sql).toBe(`(t."field_101" IS NULL OR t."field_101" = '')`);
  });

  it('joins with OR when matching any', () => {
    const params = new Params();
    const sql = buildWhere(
      collection,
      [
        { field: 'status', operator: 'eq', value: 'ok' },
        { field: 'mileage', operator: 'gt', value: 10 },
      ],
      'any',
      params,
    );
    expect(sql).toBe('t."field_103" = $1 OR t."field_102" > $2');
  });
});

describe('ordering and pagination', () => {
  it('defaults to insertion order with no extra sort key', () => {
    const params = new Params();
    const { text, plan } = buildListStatement(collection, baseQuery, params, [
      't."id"::text AS "id"',
    ]);

    expect(plan.sortExpression).toBeNull();
    expect(text).toContain('ORDER BY t."id" ASC');
    expect(params.all).toEqual([51]);
  });

  it('pins NULLS LAST and adds the id tiebreaker', () => {
    const { text } = buildListStatement(
      collection,
      { ...baseQuery, sort: { field: 'mileage', direction: 'desc' } },
      new Params(),
      ['t."id"::text AS "id"'],
    );
    expect(text).toContain('ORDER BY t."field_102" DESC NULLS LAST, t."id" ASC');
  });

  it('refuses to sort on a field type that has no ordering', () => {
    expect(() =>
      buildListStatement(
        collection,
        { ...baseQuery, sort: { field: 'technicians', direction: 'asc' } },
        new Params(),
        [],
      ),
    ).toThrow(InvalidQueryError);
  });

  it('fetches one extra row to detect the next page', () => {
    const params = new Params();
    buildListStatement(collection, { ...baseQuery, limit: 25 }, params, []);
    expect(params.all.at(-1)).toBe(26);
  });

  /**
   * With NULLS LAST the null rows form a trailing block, so resuming needs both the
   * "still in the non-null block" case and the "already past it" case.
   */
  it('builds a keyset predicate that spans the null boundary', () => {
    const cursor = Buffer.from(JSON.stringify({ v: '500', i: '10' })).toString('base64url');
    const params = new Params();
    const { text } = buildListStatement(
      collection,
      { ...baseQuery, sort: { field: 'mileage', direction: 'asc' }, cursor },
      params,
      [],
    );

    expect(text).toContain('t."field_102" > $2');
    expect(text).toContain('t."field_102" = $2 AND t."id" > $1');
    expect(text).toContain('t."field_102" IS NULL');
  });

  it('only walks ids once inside the null block', () => {
    const cursor = Buffer.from(JSON.stringify({ v: null, i: '10' })).toString('base64url');
    const params = new Params();
    const { text } = buildListStatement(
      collection,
      { ...baseQuery, sort: { field: 'mileage', direction: 'asc' }, cursor },
      params,
      [],
    );

    expect(text).toContain('(t."field_102" IS NULL AND t."id" > $1)');
    expect(text).not.toContain('t."field_102" >');
  });

  it('parenthesises an any-match so the cursor is not swallowed by OR', () => {
    const cursor = Buffer.from(JSON.stringify({ v: null, i: '3' })).toString('base64url');
    const { text } = buildListStatement(
      collection,
      {
        ...baseQuery,
        match: 'any',
        filters: [
          { field: 'status', operator: 'eq', value: 'ok' },
          { field: 'registration', operator: 'is_empty' },
        ],
        cursor,
      },
      new Params(),
      [],
    );

    // The live predicate now leads the WHERE, so this no longer anchors on `WHERE (`.
    // The property under test is unchanged: the OR is parenthesised, so the keyset
    // predicate is ANDed with the whole disjunction rather than becoming one more
    // alternative of it.
    expect(text).toMatch(/\(.*OR.*\) AND t\."id" > \$\d+/s);
  });

  it('excludes tombstoned rows from every list, before any caller filter', () => {
    const { text } = buildListStatement(collection, baseQuery, new Params(), []);

    // One line in one builder is what makes a deleted record invisible everywhere,
    // rather than in each of the places somebody remembered to filter.
    expect(text).toContain('WHERE t."deleted_at" IS NULL');
  });

  it('qualifies the tombstone predicate with the row alias', () => {
    // A bare `deleted_at IS NULL` works here and becomes `column reference is
    // ambiguous` the moment a statement joins another table carrying the column —
    // at run time, inside the worker. See decisions.md §3.
    expect(LIVE_ROWS).toBe('t."deleted_at" IS NULL');
  });
});
