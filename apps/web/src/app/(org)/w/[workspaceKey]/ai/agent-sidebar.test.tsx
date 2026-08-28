import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import { mockPathname } from '@/test/route-state';
import type { AgentSummaryView } from '@/lib/server/api';
import { AgentSidebar } from './agent-sidebar';

const agent = (
  key: string,
  name: string,
  overrides: Partial<AgentSummaryView> = {},
): AgentSummaryView => ({
  id: 1,
  key,
  name,
  description: null,
  status: 'published',
  publishedVersion: 1,
  latestVersion: 1,
  updatedAt: '2026-08-01T00:00:00Z',
  ...overrides,
});

describe('AgentSidebar', () => {
  beforeEach(() => {
    mockPathname('/w/operations/ai/construction_coordinator');
  });

  it('lists every agent as its own URL', () => {
    render(
      <AgentSidebar
        agents={[agent('construction_coordinator', 'Construction Coordinator')]}
        workspaceKey="operations"
        canEdit
      />,
    );
    expect(screen.getByRole('link', { name: /Construction Coordinator/ })).toHaveAttribute(
      'href',
      '/w/operations/ai/construction_coordinator',
    );
  });

  it('marks the open agent', () => {
    render(
      <AgentSidebar
        agents={[
          agent('construction_coordinator', 'Construction Coordinator'),
          agent('other', 'Other'),
        ]}
        workspaceKey="operations"
        canEdit
      />,
    );
    expect(screen.getByRole('link', { name: /Construction Coordinator/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('link', { name: /Other/ })).not.toHaveAttribute('aria-current');
  });

  it('shows a draft ahead of what is published', () => {
    render(
      <AgentSidebar
        agents={[agent('a', 'A', { publishedVersion: 2, latestVersion: 3 })]}
        workspaceKey="operations"
        canEdit
      />,
    );
    expect(screen.getByText('Draft changes')).toBeInTheDocument();
  });

  /*
    An archived agent is neither published nor draft — it is switched off, and saying
    "Published v1" about something that will not answer is the most expensive way this
    chip can be wrong.
  */
  it('reports an archived agent as disabled rather than published', () => {
    render(
      <AgentSidebar
        agents={[agent('a', 'A', { status: 'archived' })]}
        workspaceKey="operations"
        canEdit
      />,
    );
    expect(screen.getByText('Disabled')).toBeInTheDocument();
    expect(screen.queryByText('Published v1')).not.toBeInTheDocument();
  });

  it('hides New agent from an ordinary member', () => {
    render(<AgentSidebar agents={[]} workspaceKey="operations" canEdit={false} />);
    expect(screen.queryByRole('button', { name: 'New agent' })).not.toBeInTheDocument();
  });
});
