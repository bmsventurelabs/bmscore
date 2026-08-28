import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import { mockPathname } from '@/test/route-state';
import type { WorkflowSummaryView } from '@/lib/server/api';
import { AutomationSidebar } from './automation-sidebar';

const workflow = (
  key: string,
  name: string,
  overrides: Partial<WorkflowSummaryView> = {},
): WorkflowSummaryView => ({
  id: 1,
  key,
  name,
  description: null,
  isEnabled: true,
  currentVersion: 1,
  createdAt: '2026-08-01T00:00:00Z',
  updatedAt: '2026-08-01T00:00:00Z',
  ...overrides,
});

const workflows = [
  workflow('site_issue_triage', 'Site issue triage'),
  workflow('escalate', 'Escalate to contractor', { currentVersion: null }),
];

describe('AutomationSidebar', () => {
  beforeEach(() => {
    mockPathname('/w/operations/automations/site_issue_triage');
  });

  it('lists every automation as its own URL', () => {
    render(<AutomationSidebar workflows={workflows} workspaceKey="operations" canEdit />);
    expect(screen.getByRole('link', { name: /Site issue triage/ })).toHaveAttribute(
      'href',
      '/w/operations/automations/site_issue_triage',
    );
  });

  it('marks the open automation', () => {
    render(<AutomationSidebar workflows={workflows} workspaceKey="operations" canEdit />);
    expect(screen.getByRole('link', { name: /Site issue triage/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('link', { name: /Escalate/ })).not.toHaveAttribute('aria-current');
  });

  /*
    The same chip the builder's header shows, so "what state is this in" has one answer
    wherever it is asked — and one that says whether what is running is what you would see.
  */
  it('shows each automation’s publish state', () => {
    render(<AutomationSidebar workflows={workflows} workspaceKey="operations" canEdit />);
    expect(screen.getByText('Published v1')).toBeInTheDocument();
    expect(screen.getByText('Not published')).toBeInTheDocument();
  });

  it('reports a disabled automation as disabled rather than published', () => {
    render(
      <AutomationSidebar
        workflows={[workflow('paused', 'Paused one', { isEnabled: false })]}
        workspaceKey="operations"
        canEdit
      />,
    );
    expect(screen.getByText('Disabled')).toBeInTheDocument();
    expect(screen.queryByText('Published v1')).not.toBeInTheDocument();
  });

  it('hides New automation from an ordinary member', () => {
    render(<AutomationSidebar workflows={workflows} workspaceKey="operations" canEdit={false} />);
    expect(screen.queryByRole('button', { name: 'New automation' })).not.toBeInTheDocument();
  });
});
