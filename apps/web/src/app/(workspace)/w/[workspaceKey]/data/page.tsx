import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Box, Stack } from '@chakra-ui/react';
import { LuTable } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { TableTabs } from './table-tabs';

export const metadata: Metadata = { title: 'Data · bmscore' };

/**
 * The Data section with no table chosen.
 *
 * Redirects into the first table, because a workspace with tables has no useful "no
 * table selected" state — the tabs are the navigation and one of them is always the
 * one you want. The page only renders when there are none at all.
 */
export default async function DataIndexPage({
  params,
}: {
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, selected } = await resolveOrganisation(
    `/w/${encodeURIComponent(workspaceKey)}/data`,
  );

  const { collections } = await api.listCollections(
    session,
    selected.organisation_id,
    workspaceKey,
  );

  if (collections.length > 0) {
    redirect(
      `/w/${encodeURIComponent(workspaceKey)}/data/${encodeURIComponent(collections[0]!.key)}`,
    );
  }

  const canEditSchema = selected.role === 'owner' || selected.role === 'admin';

  return (
    <Stack gap={0} height="100dvh">
      <Box px={{ base: 4, md: 6 }} pt={4}>
        <TableTabs
          collections={collections}
          activeKey={null}
          workspaceKey={workspaceKey}
          canEditSchema={canEditSchema}
        />
      </Box>
      <Box px={{ base: 4, md: 6 }} py={8}>
        <EmptyState
          icon={<LuTable />}
          title="No tables yet"
          description={
            canEditSchema
              ? 'Create a table with the + above, or install a template from the organisation dashboard to get a working set.'
              : 'This workspace has no tables. An owner or admin can create one, or install a template.'
          }
        />
      </Box>
    </Stack>
  );
}
