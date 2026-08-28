import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import { mockPathname } from '@/test/route-state';
import type { CollectionView } from '@/lib/server/api';
import { TableSidebar } from './table-sidebar';

const collection = (key: string, name: string): CollectionView => ({
  id: 1,
  key,
  name,
  description: null,
  is_system: false,
  fields: [],
});

const collections = [
  collection('customers', 'Customers'),
  collection('site_issues', 'Site Issues'),
];

describe('TableSidebar', () => {
  beforeEach(() => {
    mockPathname('/w/operations/data/customers');
  });

  it('lists every table as its own URL', () => {
    render(<TableSidebar collections={collections} workspaceKey="operations" canEditSchema />);
    expect(screen.getByRole('link', { name: 'Customers' })).toHaveAttribute(
      'href',
      '/w/operations/data/customers',
    );
    expect(screen.getByRole('link', { name: 'Site Issues' })).toHaveAttribute(
      'href',
      '/w/operations/data/site_issues',
    );
  });

  it('marks the open table', () => {
    render(<TableSidebar collections={collections} workspaceKey="operations" canEditSchema />);
    expect(screen.getByRole('link', { name: 'Customers' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Site Issues' })).not.toHaveAttribute('aria-current');
  });

  /*
    The table stays lit while a record inside it is open. It is derived from the path
    rather than a prop because this renders in `data/layout.tsx`, and a layout is not
    given its children's params.
  */
  it('stays lit on a sub-route of the open table', () => {
    mockPathname('/w/operations/data/customers/anything');
    render(<TableSidebar collections={collections} workspaceKey="operations" canEditSchema />);
    expect(screen.getByRole('link', { name: 'Customers' })).toHaveAttribute('aria-current', 'page');
  });

  // `site_issues` is not a sub-route of `customers`, and neither prefixes the other, but
  // a naive `startsWith` on a table whose key prefixes another's would light both.
  it('does not light a table whose key merely prefixes the path', () => {
    mockPathname('/w/operations/data/customers_archive');
    render(<TableSidebar collections={collections} workspaceKey="operations" canEditSchema />);
    expect(screen.queryByRole('link', { current: 'page' })).not.toBeInTheDocument();
  });

  it('offers New table to somebody who may change the schema', () => {
    render(<TableSidebar collections={collections} workspaceKey="operations" canEditSchema />);
    expect(screen.getByRole('button', { name: 'New table' })).toBeInTheDocument();
  });

  // Creating a collection runs DDL and needs owner or admin; offering it to a member is
  // an invitation to a 403.
  it('hides New table from an ordinary member', () => {
    render(
      <TableSidebar collections={collections} workspaceKey="operations" canEditSchema={false} />,
    );
    expect(screen.queryByRole('button', { name: 'New table' })).not.toBeInTheDocument();
  });

  it('says so when the workspace has no tables', () => {
    render(<TableSidebar collections={[]} workspaceKey="operations" canEditSchema />);
    expect(screen.getByText('None yet.')).toBeInTheDocument();
  });
});
