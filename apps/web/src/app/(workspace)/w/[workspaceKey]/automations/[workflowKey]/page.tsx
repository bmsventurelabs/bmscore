import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Flex } from '@chakra-ui/react';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { parseDefinition } from '@/lib/workflow';
import { AutomationList } from '../automation-list';
import { Builder } from '../builder';

export const metadata: Metadata = { title: 'Automations · bmscore' };

export default async function AutomationPage({
  params,
}: {
  params: Promise<{ workspaceKey: string; workflowKey: string }>;
}) {
  const { workspaceKey, workflowKey } = await params;
  const base = `/w/${encodeURIComponent(workspaceKey)}/automations`;
  const { session, selected } = await resolveOrganisation(`${base}/${workflowKey}`);
  const organisationId = selected.organisation_id;

  let detail;
  try {
    detail = await api.getWorkflow(session, organisationId, workspaceKey, workflowKey);
  } catch (error) {
    if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
      notFound();
    }
    throw error;
  }

  // Everything the properties panel needs to offer real choices rather than free text:
  // the tables a record step can touch, the agents an agent step can call, and the
  // automations a start step can hand off to.
  const [{ workflows }, { collections }, { agents }, { runs }] = await Promise.all([
    api.listWorkflows(session, organisationId, workspaceKey),
    api.listCollections(session, organisationId, workspaceKey),
    api.listAgents(session, organisationId, workspaceKey),
    api.listWorkflowRuns(session, organisationId, workspaceKey, workflowKey),
  ]);

  const canEdit = selected.role === 'owner' || selected.role === 'admin';

  return (
    <Flex height="100dvh" overflow="hidden">
      <AutomationList
        workflows={workflows}
        activeKey={workflowKey}
        workspaceKey={workspaceKey}
        canEdit={canEdit}
      />
      <Builder
        // Remounts when the automation changes, so the draft never carries across.
        key={workflowKey}
        workspaceKey={workspaceKey}
        workflow={detail.workflow}
        triggers={detail.triggers}
        initialDefinition={parseDefinition(detail.definition)}
        latestVersion={detail.latest_version}
        collections={collections}
        agents={agents}
        workflows={workflows}
        runs={runs}
        canEdit={canEdit}
      />
    </Flex>
  );
}
