import type { Metadata } from 'next';
import { Container, Stack } from '@chakra-ui/react';
import { LuWorkflow } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export const metadata: Metadata = { title: 'Automations · bmscore' };

/** Placeholder. Phase 3 replaces this with the three-column builder. */
export default async function AutomationsPage({
  params,
}: {
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, selected } = await resolveOrganisation(`/w/${workspaceKey}/automations`);
  const { workflows } = await api.listWorkflows(
    session,
    selected.organisation_id,
    workspaceKey,
  );

  return (
    <Container maxW="full" py={{ base: 6, md: 8 }} px={{ base: 4, md: 8 }}>
      <Stack gap={6}>
        <PageHeader
          title="Automations"
          description={`${workflows.length} automation${workflows.length === 1 ? '' : 's'} in this workspace.`}
        />
        <EmptyState
          icon={<LuWorkflow />}
          title="Automation builder not built yet"
          description={
            workflows.length > 0
              ? `This workspace holds: ${workflows.map((w) => w.name).join(', ')}.`
              : 'No automations yet. Install a template from the organisation dashboard to get one.'
          }
        />
      </Stack>
    </Container>
  );
}
