import { describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import { WorkspaceHeader } from './workspace-header';

const props = {
  organisationName: 'Northwind Facilities',
  workspaceName: 'Field Operations',
  workspaceKey: 'field-ops',
};

describe('WorkspaceHeader', () => {
  /*
    The breadcrumb is the whole reason this component exists: it is what makes
    "a workspace inside an organisation" visible, where the old workspace rail expressed
    it as a back arrow hidden in a tooltip.
  */
  it('names both levels, with the organisation linking out of the workspace', () => {
    render(<WorkspaceHeader {...props} canManage />);
    expect(screen.getByRole('link', { name: 'Northwind Facilities' })).toHaveAttribute(
      'href',
      '/workspaces',
    );
    expect(screen.getByRole('heading', { name: 'Field Operations' })).toBeInTheDocument();
  });

  it('offers Share to an admin', () => {
    render(<WorkspaceHeader {...props} canManage />);
    expect(screen.getByRole('link', { name: /Share/ })).toHaveAttribute(
      'href',
      '/settings/sharing',
    );
  });

  /*
    Sharing and workspace administration are admin-gated server-side, so showing them to
    an ordinary member is an invitation to a 403 — a control that is visible and refuses
    is worse than one that is absent.
  */
  it('hides Share from an ordinary member', () => {
    render(<WorkspaceHeader {...props} canManage={false} />);
    expect(screen.queryByRole('link', { name: /Share/ })).not.toBeInTheDocument();
  });

  it('keeps the workspace actions behind one control', () => {
    render(<WorkspaceHeader {...props} canManage={false} />);
    expect(screen.getByRole('button', { name: 'Workspace actions' })).toBeInTheDocument();
  });
});
