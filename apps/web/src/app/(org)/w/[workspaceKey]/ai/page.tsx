import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Flex } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveAgents } from '@/lib/server/collections';
import { NoAgentsYet } from './agent-sidebar';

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

  const agents = await resolveAgents(session, selected.organisation_id, workspaceKey);
  if (agents.length > 0) {
    redirect(`${base}/${encodeURIComponent(agents[0]!.key)}`);
  }

  return (
    <Flex direction="column" flex="1" minW={0} minH={0} bg="bg.panel">
      <NoAgentsYet canEdit={selected.role === 'owner' || selected.role === 'admin'} />
    </Flex>
  );
}
