import type { Metadata } from 'next';
import { SimpleGrid, Stack } from '@chakra-ui/react';
import { LuCircleCheckBig } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { FormAlert } from '@/components/form-alert';
import { PageHeader } from '@/components/page-header';
import { api } from '@/lib/server/api';
import { fanOutWorkspaces } from '@/lib/server/fan-out';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveDirectory } from '@/lib/server/profile';
import { ApprovalCard } from './approval-card';

export const metadata: Metadata = { title: 'Approvals · bmscore' };

export default async function ApprovalsPage() {
  const { session, selected } = await resolveOrganisation('/approvals');
  const [{ workspaces }, people] = await Promise.all([
    api.listWorkspaces(session, selected.organisation_id),
    // Who asked for each decision. One directory read for the whole page, fanned out
    // across every workspace's approvals below.
    resolveDirectory(session, selected.organisation_id),
  ]);

  const result = await fanOutWorkspaces(workspaces, async (workspaceKey) => {
    const { approvals } = await api.listApprovals(
      session,
      selected.organisation_id,
      workspaceKey,
      'pending',
    );
    return approvals;
  });

  const pending = result.rows
    .flatMap((row) => row.items.map((approval) => ({ approval, workspace: row.workspace })))
    .sort(
      (a, b) => new Date(a.approval.createdAt).getTime() - new Date(b.approval.createdAt).getTime(),
    );

  return (
    <Stack gap={6}>
      <PageHeader
        title="Approvals"
        description="Automations paused waiting on a decision, across every workspace you can reach."
      />

      {result.failed.length > 0 ? (
        <FormAlert status="info">
          Could not load approvals for {result.failed.join(', ')}. Everything else is shown below.
        </FormAlert>
      ) : null}

      {pending.length === 0 ? (
        <EmptyState
          icon={<LuCircleCheckBig />}
          title="Nothing waiting on you"
          description="When an automation reaches an approval step it pauses here until someone approves or rejects it."
        />
      ) : (
        <SimpleGrid columns={{ base: 1, xl: 2 }} gap={4}>
          {pending.map(({ approval, workspace }) => (
            <ApprovalCard
              key={`${workspace.key}:${approval.id}`}
              approval={approval}
              workspace={workspace}
              people={people}
            />
          ))}
        </SimpleGrid>
      )}
    </Stack>
  );
}
