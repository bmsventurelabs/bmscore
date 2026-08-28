import { Flex } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveAgents } from '@/lib/server/collections';
import { AgentSidebar } from './agent-sidebar';

/**
 * AI's own shell: the agent list, and the editor beside it.
 *
 * The same arrangement Data and Automations use — a layout so switching agent replaces
 * only the editor, and `loading.tsx` beside it then means "this agent is loading" rather
 * than "you are leaving AI".
 */
export default async function AiLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, selected } = await resolveOrganisation(
    `/w/${encodeURIComponent(workspaceKey)}/ai`,
  );

  const agents = await resolveAgents(session, selected.organisation_id, workspaceKey);
  const canEdit = selected.role === 'owner' || selected.role === 'admin';

  /*
    Stacked below `md`, where `ToolSidebar` renders its list as a drawer trigger rather
    than a column — 15rem of list on a 375px screen leaves nothing for the tool itself.
  */
  return (
    <Flex direction={{ base: 'column', md: 'row' }} flex="1" minW={0} minH={0} overflow="hidden">
      <AgentSidebar agents={agents} workspaceKey={workspaceKey} canEdit={canEdit} />
      {children}
    </Flex>
  );
}
