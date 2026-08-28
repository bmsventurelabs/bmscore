import { describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import type { FieldType, FieldView } from '@/lib/server/api';
import { CellValue } from './cell-value';

const field = (type: FieldType, overrides: Partial<FieldView> = {}): FieldView => ({
  key: 'f',
  name: 'Field',
  type,
  required: false,
  unique: false,
  options: {},
  related_collection: null,
  position: 0,
  ...overrides,
});

describe('CellValue', () => {
  it.each([null, undefined, ''])('shows an em dash for %p rather than an empty cell', (value) => {
    render(<CellValue field={field('text')} value={value as null} />);
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('renders a single select as its own text', () => {
    render(<CellValue field={field('single_select')} value="Critical" />);
    expect(screen.getByText('Critical')).toBeInTheDocument();
  });

  /*
    The colour is derived from the text, so two different statuses must not come out
    identical — that is the whole reason `toneForChoice` exists. Asserting on the
    `colorPalette` data attribute rather than a computed colour keeps this a test of the
    mapping, not of the palette's current hex values.
  */
  it('gives different select values different palettes', () => {
    const { container: a } = render(<CellValue field={field('single_select')} value="Critical" />);
    const { container: b } = render(<CellValue field={field('single_select')} value="Minor" />);
    const paletteOf = (root: HTMLElement) =>
      root.querySelector('[data-scope="badge"], .chakra-badge')?.className;
    expect(paletteOf(a)).not.toEqual(paletteOf(b));
  });

  it('marks a true checkbox and leaves a false one unmarked', () => {
    render(<CellValue field={field('boolean')} value={true} />);
    expect(screen.getByLabelText('Yes')).toBeInTheDocument();

    render(<CellValue field={field('boolean')} value={false} />);
    expect(screen.getByLabelText('No')).toBeInTheDocument();
  });

  it('names a person from the directory', () => {
    render(
      <CellValue field={field('user')} value="user-1" people={{ 'user-1': 'Ayanda Ntuli' }} />,
    );
    expect(screen.getByText('Ayanda Ntuli')).toBeInTheDocument();
  });

  /*
    Somebody who has left the organisation has no membership row left to name them by.
    Showing the raw id is the honest answer — a placeholder like "Unknown user" would
    claim we know they are one person rather than that we cannot resolve the id.
  */
  it('falls back to the raw id for somebody the directory cannot name', () => {
    render(<CellValue field={field('user')} value="user-gone" people={{}} />);
    const cell = screen.getByText('user-gone');
    expect(cell).toBeInTheDocument();
    expect(cell).toHaveAttribute('title', 'No longer a member of this organisation');
  });

  it('shows linked records by label', () => {
    render(
      <CellValue
        field={field('relationship', { related_collection: 'sites' })}
        value={[
          { id: '1', label: 'North Yard' },
          { id: '2', label: 'South Gate' },
        ]}
      />,
    );
    expect(screen.getByText('North Yard')).toBeInTheDocument();
    expect(screen.getByText('South Gate')).toBeInTheDocument();
  });

  // A collection with no text-ish field has no label to show, so the id stands in.
  it('shows a linked record with no label by its id', () => {
    render(
      <CellValue
        field={field('relationship', { related_collection: 'sites' })}
        value={[{ id: '7', label: null }]}
      />,
    );
    expect(screen.getByText('#7')).toBeInTheDocument();
  });

  it('summarises more than three links rather than listing them all', () => {
    render(
      <CellValue
        field={field('relationship', { related_collection: 'sites' })}
        value={[1, 2, 3, 4, 5].map((n) => ({ id: String(n), label: `Site ${n}` }))}
      />,
    );
    expect(screen.getByText('Site 3')).toBeInTheDocument();
    expect(screen.queryByText('Site 4')).not.toBeInTheDocument();
    expect(screen.getByText('+2')).toBeInTheDocument();
  });

  it('names a single attachment and counts several', () => {
    const file = (id: string, name: string) => ({
      id,
      file_name: name,
      content_type: null,
      size_bytes: null,
      status: 'ready',
    });

    render(<CellValue field={field('file')} value={[file('1', 'permit.pdf')]} />);
    expect(screen.getByText('permit.pdf')).toBeInTheDocument();

    render(<CellValue field={field('file')} value={[file('1', 'a.pdf'), file('2', 'b.pdf')]} />);
    expect(screen.getByText('2 files')).toBeInTheDocument();
  });
});
