import type { Metadata } from 'next';
import { Container, Stack } from '@chakra-ui/react';
import { LuBot } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export const metadata: Metadata = { title: 'AI · bmscore' };

/** Placeholder. Phase 4 replaces this with the agent config, access, chat and channels. */
export default async function AiPage({
  params,
}: {
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, selected } = await resolveOrganisation(`/w/${workspaceKey}/ai`);
  const { agents } = await api.listAgents(session, selected.organisation_id, workspaceKey);

  return (
    <Container maxW="full" py={{ base: 6, md: 8 }} px={{ base: 4, md: 8 }}>
      <Stack gap={6}>
        <PageHeader
          title="AI"
          description={`${agents.length} agent${agents.length === 1 ? '' : 's'} in this workspace.`}
        />
        <EmptyState
          icon={<LuBot />}
          title="Agent interface not built yet"
          description={
            agents.length > 0
              ? `This workspace holds: ${agents.map((a) => a.name).join(', ')}.`
              : 'No agents yet. Install a template from the organisation dashboard to get one.'
          }
        />
      </Stack>
    </Container>
  );
}
