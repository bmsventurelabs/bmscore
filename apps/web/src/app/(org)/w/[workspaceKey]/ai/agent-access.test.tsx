import { describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import type { AgentPermissionView, CollectionView } from '@/lib/server/api';
import { AgentAccess } from './agent-access';

const collection = (key: string, name: string): CollectionView => ({
  id: 1,
  key,
  name,
  description: null,
  is_system: false,
  fields: [],
});

const collections = [collection('parts', 'Parts'), collection('work_orders', 'Work Orders')];

const granted = (
  collectionKey: string,
  canRead = true,
  canCreate = false,
  canUpdate = false,
  canDelete = false,
): AgentPermissionView => ({
  collectionKey,
  collectionName: collectionKey,
  canRead,
  canCreate,
  canUpdate,
  canDelete,
});

const props = { workspaceKey: 'operations', agentKey: 'coordinator', canEdit: true };

describe('AgentAccess', () => {
  /*
    The backend's actions are read/create/update/delete and stay that way on the wire.
    What changes is what the grid *says* — the person ticking these boxes is deciding what
    an agent may do to their work, not reviewing a CRUD table.
  */
  it('heads the columns in the person’s words, not the API’s', () => {
    render(<AgentAccess {...props} collections={collections} permissions={[]} />);
    for (const label of ['View', 'Add', 'Edit', 'Delete']) {
      expect(screen.getByRole('columnheader', { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole('columnheader', { name: 'Create' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Read' })).not.toBeInTheDocument();
  });

  it('summarises the grid as sentences', () => {
    render(
      <AgentAccess
        {...props}
        collections={collections}
        permissions={[granted('parts'), granted('work_orders', true, false, true)]}
      />,
    );
    expect(screen.getByText('It can view Parts and Work Orders.')).toBeInTheDocument();
    expect(screen.getByText('It can edit Work Orders.')).toBeInTheDocument();
  });

  /*
    Unticked is not "refused", it is "invisible" — `list_collections` never returns the
    table, so the agent cannot discover it exists. That distinction matters when reasoning
    about what an agent could possibly do, so the screen says it.
  */
  it('says plainly that nothing is reachable when nothing is granted', () => {
    render(<AgentAccess {...props} collections={collections} permissions={[]} />);
    expect(screen.getByText(/cannot reach any table/)).toBeInTheDocument();
  });

  it('explains that an unticked table is invisible rather than refused', () => {
    render(<AgentAccess {...props} collections={collections} permissions={[]} />);
    expect(screen.getByText(/invisible to the agent, not merely refused/)).toBeInTheDocument();
  });

  it('locks the matrix for somebody who may not change it', () => {
    render(<AgentAccess {...props} canEdit={false} collections={collections} permissions={[]} />);
    expect(screen.getByRole('checkbox', { name: 'View Parts' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Save access/ })).not.toBeInTheDocument();
  });

  it('has nothing to grant when the workspace has no tables', () => {
    render(<AgentAccess {...props} collections={[]} permissions={[]} />);
    expect(screen.getByText(/no tables yet/)).toBeInTheDocument();
  });
});
