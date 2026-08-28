import { Flex } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveWorkflows } from '@/lib/server/collections';
import { AutomationSidebar } from './automation-sidebar';

/**
 * Automations' own shell: the list, and the builder beside it.
 *
 * A layout rather than something each page renders, so switching automation replaces only
 * the canvas — and `loading.tsx` beside this file then means "the graph is loading"
 * rather than "the whole section is loading". The same arrangement Data uses, for the
 * same reason.
 */
export default async function AutomationsLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, selected } = await resolveOrganisation(
    `/w/${encodeURIComponent(workspaceKey)}/automations`,
  );

  const workflows = await resolveWorkflows(session, selected.organisation_id, workspaceKey);
  const canEdit = selected.role === 'owner' || selected.role === 'admin';

  /*
    Stacked below `md`, where `ToolSidebar` renders its list as a drawer trigger rather
    than a column — 15rem of list on a 375px screen leaves nothing for the tool itself.
  */
  return (
    <Flex direction={{ base: 'column', md: 'row' }} flex="1" minW={0} minH={0} overflow="hidden">
      <AutomationSidebar workflows={workflows} workspaceKey={workspaceKey} canEdit={canEdit} />
      {children}
    </Flex>
  );
}
