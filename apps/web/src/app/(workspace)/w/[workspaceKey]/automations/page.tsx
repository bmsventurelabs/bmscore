import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Flex, Stack } from '@chakra-ui/react';
import { LuWorkflow } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { AutomationList } from './automation-list';

export const metadata: Metadata = { title: 'Automations · bmscore' };

/**
 * Automations with none selected.
 *
 * Redirects into the first, because the list is the navigation and one of them is
 * always the one you want. The page only renders when there are none at all.
 */
export default async function AutomationsIndexPage({
  params,
}: {
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const base = `/w/${encodeURIComponent(workspaceKey)}/automations`;
  const { session, selected } = await resolveOrganisation(base);

  const { workflows } = await api.listWorkflows(session, selected.organisation_id, workspaceKey);

  if (workflows.length > 0) {
    redirect(`${base}/${encodeURIComponent(workflows[0]!.key)}`);
  }

  const canEdit = selected.role === 'owner' || selected.role === 'admin';

  return (
    <Flex height="100dvh" overflow="hidden">
      <AutomationList
        workflows={workflows}
        activeKey={null}
        workspaceKey={workspaceKey}
        canEdit={canEdit}
      />
      <Stack flex="1" p={8} minW={0}>
        <EmptyState
          icon={<LuWorkflow />}
          title="No automations yet"
          description={
            canEdit
              ? 'Create one to start with a trigger and build a chain of steps, or install a template from the organisation dashboard to get a working example.'
              : 'This workspace has no automations. An owner or admin can create one.'
          }
        />
      </Stack>
    </Flex>
  );
}
