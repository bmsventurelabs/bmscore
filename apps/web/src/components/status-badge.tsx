import { Badge } from '@chakra-ui/react';

/**
 * The palette for every run / approval / agent status the backend can produce.
 *
 * Exhaustive against `WORKFLOW_RUN_STATUSES`, `APPROVAL_STATUSES` and `AGENT_STATUSES`.
 * Anything not listed falls through to grey rather than throwing — a status the UI has
 * not been taught about should be visible, not fatal.
 */
const PALETTE: Record<string, string> = {
  // workflow runs
  running: 'blue',
  waiting: 'orange',
  succeeded: 'green',
  failed: 'red',
  cancelled: 'gray',
  // approvals
  pending: 'orange',
  approved: 'green',
  rejected: 'red',
  // agents
  draft: 'gray',
  published: 'green',
  archived: 'gray',
};

export function StatusBadge({ status, size = 'sm' }: { status: string; size?: 'sm' | 'md' }) {
  return (
    <Badge colorPalette={PALETTE[status] ?? 'gray'} size={size} variant="subtle">
      {status}
    </Badge>
  );
}
