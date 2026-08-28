import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Flex } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveCollections } from '@/lib/server/collections';
import { NoTablesYet } from './table-sidebar';

export const metadata: Metadata = { title: 'Data · bmscore' };

/**
 * The Data section with no table chosen.
 *
 * Redirects into the first table, because a workspace with tables has no useful "no table
 * selected" state — the list is the navigation and one of them is always the one you
 * want. This page only renders when there are none at all.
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

  // The same array the layout's table list rendered from — `cache()`-deduped, not a
  // second request.
  const collections = await resolveCollections(session, selected.organisation_id, workspaceKey);

  if (collections.length > 0) {
    redirect(
      `/w/${encodeURIComponent(workspaceKey)}/data/${encodeURIComponent(collections[0]!.key)}`,
    );
  }

  return (
    <Flex direction="column" flex="1" minW={0} minH={0} bg="bg.panel">
      <NoTablesYet canEditSchema={selected.role === 'owner' || selected.role === 'admin'} />
    </Flex>
  );
}
