import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Box, Flex } from '@chakra-ui/react';
import { ApiRequestError, api, type AgentThreadView } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { AgentForm } from '../agent-form';
import { AgentList } from '../agent-list';
import { SettingsPanel } from '../settings-panel';

export const metadata: Metadata = { title: 'AI · bmscore' };

export default async function AgentPage({
  params,
}: {
  params: Promise<{ workspaceKey: string; agentKey: string }>;
}) {
  const { workspaceKey, agentKey } = await params;
  const base = `/w/${encodeURIComponent(workspaceKey)}/ai`;
  const { session, selected } = await resolveOrganisation(`${base}/${agentKey}`);
  const organisationId = selected.organisation_id;

  let detail;
  try {
    detail = await api.getAgent(session, organisationId, workspaceKey, agentKey);
  } catch (error) {
    if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
      notFound();
    }
    throw error;
  }

  const [{ agents }, { collections }, { models }] = await Promise.all([
    api.listAgents(session, organisationId, workspaceKey),
    api.listCollections(session, organisationId, workspaceKey),
    api.listModels(session, organisationId, workspaceKey),
  ]);

  // Threads are scoped to whoever created them, so this is the caller's own
  // conversations and nobody else's.
  let threads: AgentThreadView[];
  try {
    threads = (await api.listThreads(session, organisationId, workspaceKey, agentKey)).threads;
  } catch {
    threads = [];
  }

  const canEdit = selected.role === 'owner' || selected.role === 'admin';

  return (
    <Flex flex="1" minH={0} overflow="hidden">
      <AgentList
        agents={agents}
        activeKey={agentKey}
        workspaceKey={workspaceKey}
        canEdit={canEdit}
      />

      <Flex flex="1" minW={0} minH={0}>
        <Box flex="1" minW={0} minH={0}>
          <AgentForm
            // Remounts per agent so a half-typed draft never carries across.
            key={agentKey}
            workspaceKey={workspaceKey}
            agent={detail.agent}
            models={models}
            canEdit={canEdit}
          />
        </Box>

        <Box
          width={{ base: '21rem', xl: '25rem' }}
          flexShrink={0}
          borderLeftWidth="1px"
          borderColor="border"
          minH={0}
          bg="bg.panel"
        >
          <SettingsPanel
            key={agentKey}
            workspaceKey={workspaceKey}
            agentKey={agentKey}
            collections={collections}
            permissions={detail.agent.permissions}
            threads={threads}
            published={Boolean(detail.agent.publishedVersion)}
            canEdit={canEdit}
          />
        </Box>
      </Flex>
    </Flex>
  );
}
