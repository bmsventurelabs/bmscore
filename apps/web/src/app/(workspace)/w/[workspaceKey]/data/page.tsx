import type { Metadata } from 'next';
import { Container, Stack } from '@chakra-ui/react';
import { LuTable } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export const metadata: Metadata = { title: 'Data · bmscore' };

/**
 * Placeholder. Phase 2 replaces this with the table interface — tabs, filters, the
 * record grid and the record drawer. It lists the workspace's collections so the shell
 * can be verified end to end against the real API rather than against a hardcoded page.
 */
export default async function DataPage({
  params,
}: {
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, selected } = await resolveOrganisation(`/w/${workspaceKey}/data`);
  const { collections } = await api.listCollections(
    session,
    selected.organisation_id,
    workspaceKey,
  );

  return (
    <Container maxW="full" py={{ base: 6, md: 8 }} px={{ base: 4, md: 8 }}>
      <Stack gap={6}>
        <PageHeader
          title="Data"
          description={`${collections.length} table${collections.length === 1 ? '' : 's'} in this workspace.`}
        />
        <EmptyState
          icon={<LuTable />}
          title="Table interface not built yet"
          description={
            collections.length > 0
              ? `This workspace holds: ${collections.map((c) => c.name).join(', ')}.`
              : 'No tables yet. Install a template from the organisation dashboard, or create one here once the table interface lands.'
          }
        />
      </Stack>
    </Container>
  );
}
