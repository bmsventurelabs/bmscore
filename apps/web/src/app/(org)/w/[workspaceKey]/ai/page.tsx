import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Flex, Stack } from '@chakra-ui/react';
import { LuBot } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { AgentList } from './agent-list';

export const metadata: Metadata = { title: 'AI · bmscore' };

/** Agents with none selected. Redirects into the first, as the other sections do. */
export default async function AiIndexPage({
  params,
}: {
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const base = `/w/${encodeURIComponent(workspaceKey)}/ai`;
  const { session, selected } = await resolveOrganisation(base);

  const { agents } = await api.listAgents(session, selected.organisation_id, workspaceKey);

  if (agents.length > 0) {
    redirect(`${base}/${encodeURIComponent(agents[0]!.key)}`);
  }

  const canEdit = selected.role === 'owner' || selected.role === 'admin';

  return (
    <Flex flex="1" minH={0} overflow="hidden">
      <AgentList agents={agents} activeKey={null} workspaceKey={workspaceKey} canEdit={canEdit} />
      <Stack flex="1" p={8} minW={0}>
        <EmptyState
          icon={<LuBot />}
          title="No agents yet"
          description={
            canEdit
              ? 'Create one to give it instructions, a model, and access to the tables it should be able to reach — or install a template from the organisation dashboard to get a working example.'
              : 'This workspace has no agents. An owner or admin can create one.'
          }
        />
      </Stack>
    </Flex>
  );
}
