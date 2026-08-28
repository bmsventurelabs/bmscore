import { describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import type { WorkflowRunView } from '@/lib/server/api';
import { RunStrip } from './run-strip';

const run = (id: number, overrides: Partial<WorkflowRunView> = {}): WorkflowRunView => ({
  id,
  workflowId: 1,
  workflowKey: 'site_issue_triage',
  workflowVersion: 1,
  threadId: `thread-${id}`,
  status: 'succeeded',
  triggerType: 'manual',
  input: null,
  output: null,
  error: null,
  startedAt: '2026-08-28T10:00:00Z',
  finishedAt: '2026-08-28T10:00:05Z',
  ...overrides,
});

describe('RunStrip', () => {
  it('renders nothing before the automation has ever run', () => {
    const { container } = render(<RunStrip runs={[]} workspaceKey="operations" />);
    expect(container).toBeEmptyDOMElement();
  });

  /*
    The whole point of the component. A failure used to be a red chip in a row of chips,
    which takes the one thing the person needs — the reason — and hides it behind a
    navigation they have to guess at.
  */
  it('shows a failed run’s reason in full', () => {
    render(
      <RunStrip
        runs={[run(9, { status: 'failed', error: 'Invalid message content: empty string.' })]}
        workspaceKey="operations"
      />,
    );
    expect(screen.getByText('Invalid message content: empty string.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View run/ })).toHaveAttribute(
      'href',
      '/activity/operations/9',
    );
  });

  // A worker that died without recording why still has to say something.
  it('says so when a failure carries no message', () => {
    render(
      <RunStrip runs={[run(9, { status: 'failed', error: null })]} workspaceKey="operations" />,
    );
    expect(screen.getByText('The worker recorded no reason.')).toBeInTheDocument();
  });

  /*
    A failure two runs back is still the thing to look at — nothing since has necessarily
    explained it — but the wording has to be honest about which run it was.
  */
  it('distinguishes the last run failing from an earlier one', () => {
    render(
      <RunStrip
        runs={[run(10), run(9, { status: 'failed', error: 'boom' })]}
        workspaceKey="operations"
      />,
    );
    expect(screen.getByText(/A recent run failed/)).toBeInTheDocument();
  });

  it('leaves successful runs as chips', () => {
    render(<RunStrip runs={[run(10), run(9)]} workspaceKey="operations" />);
    expect(screen.getByText('Recent runs')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /View run/ })).not.toBeInTheDocument();
  });

  it('links each run to its activity page', () => {
    render(<RunStrip runs={[run(10)]} workspaceKey="operations" />);
    expect(screen.getByRole('link', { name: /Run 10/ })).toHaveAttribute(
      'href',
      '/activity/operations/10',
    );
  });
});
