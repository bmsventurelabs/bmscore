import { describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import { EditorSurface } from '@/components/editor';
import type { FieldType, FieldView } from '@/lib/server/api';
import type { TableView } from '@/lib/table-view';
import { ViewToolbar } from './view-toolbar';

const field = (key: string, name: string, type: FieldType): FieldView => ({
  key,
  name,
  type,
  required: false,
  unique: false,
  options: {},
  related_collection: null,
  position: 0,
});

const fields = [
  field('title', 'Title', 'text'),
  field('description', 'Description', 'long_text'),
  field('severity', 'Severity', 'single_select'),
];

const emptyView: TableView = { filters: [], match: 'all', sort: null, cursors: [] };
const props = { fields, basePath: '/w/operations/data/site_issues' };

/**
 * The toolbar reads its styles from the surface's slot context, so rendering it bare
 * throws. That is the contract working: `EditorSurface.Toolbar` outside an
 * `EditorSurface.Root` has no height, no border and no place in the full-height column,
 * and failing loudly is better than rendering something that only looks wrong.
 */
const inSurface = (ui: React.ReactElement) => render(<EditorSurface.Root>{ui}</EditorSurface.Root>);

describe('ViewToolbar', () => {
  it('offers Filter and Sort with nothing applied', () => {
    inSurface(<ViewToolbar {...props} view={emptyView} />);
    expect(screen.getByRole('button', { name: 'Filter' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sort' })).toBeInTheDocument();
  });

  /*
    The count is the whole reason the filter editor can be collapsed by default: it says
    the table is filtered without the person having to open the panel to find out.
  */
  it('says how many filters are applied without being opened', () => {
    inSurface(
      <ViewToolbar
        {...props}
        view={{
          ...emptyView,
          filters: [
            { field: 'severity', operator: 'eq', value: 'Critical' },
            { field: 'title', operator: 'contains', value: 'gate' },
          ],
        }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Filter (2)' })).toBeInTheDocument();
  });

  it('names the field the table is sorted by', () => {
    inSurface(
      <ViewToolbar
        {...props}
        view={{ ...emptyView, sort: { field: 'severity', direction: 'asc' } }}
      />,
    );
    expect(screen.getByRole('button', { name: /Sorted by Severity/ })).toBeInTheDocument();
  });

  /*
    Sort used to be reachable only by clicking a column header, which can set a sort and
    cannot clear one — `withoutSort` had no caller at all. "Reset view" is that caller, and
    it must not appear when there is nothing to reset.
  */
  it('offers Reset view only once something is applied', () => {
    inSurface(<ViewToolbar {...props} view={emptyView} />);
    expect(screen.queryByRole('button', { name: 'Reset view' })).not.toBeInTheDocument();

    inSurface(
      <ViewToolbar
        {...props}
        view={{ ...emptyView, sort: { field: 'title', direction: 'asc' } }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Reset view' })).toBeInTheDocument();
  });

  it('opens the filter editor when filters are already applied', () => {
    inSurface(
      <ViewToolbar
        {...props}
        view={{ ...emptyView, filters: [{ field: 'severity', operator: 'eq', value: 'Critical' }] }}
      />,
    );
    expect(screen.getByLabelText('Field')).toBeInTheDocument();
    expect(screen.getByLabelText('Condition')).toBeInTheDocument();
  });

  /*
    The operator list is narrowed to what the backend accepts for the field's type. The
    registry in `packages/records` is the authority and would return a 400 either way —
    the point of mirroring it in `lib/fields.ts` is that the user is never offered one.
  */
  it('offers only the operators the chosen field type supports', () => {
    inSurface(
      <ViewToolbar
        {...props}
        view={{ ...emptyView, filters: [{ field: 'severity', operator: 'eq', value: '' }] }}
      />,
    );
    const condition = screen.getByLabelText('Condition') as HTMLSelectElement;
    const operators = [...condition.options].map((option) => option.value);
    expect(operators).toContain('contains');
    expect(operators).not.toContain('gt');
  });
});
