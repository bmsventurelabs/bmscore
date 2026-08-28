import { Flex } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveCollections } from '@/lib/server/collections';
import { TableSidebar } from './table-sidebar';

/**
 * Data's own shell: the table list, and the surface beside it.
 *
 * A layout rather than something each page renders, so switching table replaces only the
 * grid. That is what lets `loading.tsx` sit beside this file and mean "the table is
 * loading" instead of "the whole section is loading" — a spinner that takes the
 * navigation away with it is worse than no spinner at all.
 *
 * The active table is read from the path rather than passed down, because a layout is not
 * given its children's params. `parseWorkspaceRoute`'s reasoning applies: the URL is where
 * that fact lives, and reading it is cheaper than threading it.
 */
export default async function DataLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, selected } = await resolveOrganisation(
    `/w/${encodeURIComponent(workspaceKey)}/data`,
  );

  const collections = await resolveCollections(session, selected.organisation_id, workspaceKey);
  const canEditSchema = selected.role === 'owner' || selected.role === 'admin';

  /*
    Stacked below `md`, where `ToolSidebar` renders its list as a drawer trigger rather
    than a column — 15rem of list on a 375px screen leaves nothing for the tool itself.
  */
  return (
    <Flex direction={{ base: 'column', md: 'row' }} flex="1" minW={0} minH={0} overflow="hidden">
      <TableSidebar
        collections={collections}
        workspaceKey={workspaceKey}
        canEditSchema={canEditSchema}
      />
      {children}
    </Flex>
  );
}
