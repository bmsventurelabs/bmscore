import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import { mockPathname } from '@/test/route-state';
import { WorkspaceNav } from './workspace-nav';

describe('WorkspaceNav', () => {
  beforeEach(() => {
    mockPathname('/w/field-ops/data');
  });

  it('shows exactly the three tools', () => {
    render(<WorkspaceNav workspaceKey="field-ops" />);
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Data',
      'Automations',
      'AI',
    ]);
  });

  // Trash is reached from the workspace header's overflow menu. It is not a fourth tool,
  // and putting it here would suggest it is somewhere records normally live.
  it('does not offer Trash', () => {
    render(<WorkspaceNav workspaceKey="field-ops" />);
    expect(screen.queryByRole('link', { name: 'Trash' })).not.toBeInTheDocument();
  });

  it('links each tool to its own route', () => {
    render(<WorkspaceNav workspaceKey="field-ops" />);
    expect(screen.getByRole('link', { name: 'Data' })).toHaveAttribute('href', '/w/field-ops/data');
    expect(screen.getByRole('link', { name: 'AI' })).toHaveAttribute('href', '/w/field-ops/ai');
  });

  it('encodes a key that needs it', () => {
    render(<WorkspaceNav workspaceKey="field ops" />);
    expect(screen.getByRole('link', { name: 'Data' })).toHaveAttribute(
      'href',
      '/w/field%20ops/data',
    );
  });

  it('marks the open tool as the current page', () => {
    render(<WorkspaceNav workspaceKey="field-ops" />);
    expect(screen.getByRole('link', { name: 'Data' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'AI' })).not.toHaveAttribute('aria-current');
  });

  /*
    Prefix matching, not equality. Opening a table is still being in Data, and the tab
    going dark when you select a record is the kind of thing nobody notices in review.
  */
  it('keeps a tool lit on its own sub-routes', () => {
    mockPathname('/w/field-ops/data/customers');
    render(<WorkspaceNav workspaceKey="field-ops" />);
    expect(screen.getByRole('link', { name: 'Data' })).toHaveAttribute('aria-current', 'page');
  });

  // `/data` is a prefix of nothing else here, but `/ai` is a prefix of `/aircraft` in any
  // future workspace that has one — matching has to be on a segment boundary.
  it('does not light a tool whose name merely prefixes the path', () => {
    mockPathname('/w/field-ops/aircraft');
    render(<WorkspaceNav workspaceKey="field-ops" />);
    expect(screen.queryByRole('link', { current: 'page' })).not.toBeInTheDocument();
  });
});
