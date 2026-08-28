import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Flex } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveWorkflows } from '@/lib/server/collections';
import { NoAutomationsYet } from './automation-sidebar';

export const metadata: Metadata = { title: 'Automations · bmscore' };

/**
 * Automations with none selected.
 *
 * Redirects into the first, because the list is the navigation and one of them is always
 * the one you want. This page only renders when there are none at all.
 */
export default async function AutomationsIndexPage({
  params,
}: {
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const base = `/w/${encodeURIComponent(workspaceKey)}/automations`;
  const { session, selected } = await resolveOrganisation(base);

  // The same array the layout's list rendered from — `cache()`-deduped, not a second
  // request.
  const workflows = await resolveWorkflows(session, selected.organisation_id, workspaceKey);

  if (workflows.length > 0) {
    redirect(`${base}/${encodeURIComponent(workflows[0]!.key)}`);
  }

  return (
    <Flex direction="column" flex="1" minW={0} minH={0} bg="bg.panel">
      <NoAutomationsYet canEdit={selected.role === 'owner' || selected.role === 'admin'} />
    </Flex>
  );
}
