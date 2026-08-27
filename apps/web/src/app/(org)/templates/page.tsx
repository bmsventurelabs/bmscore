import type { Metadata } from 'next';
import { Stack } from '@chakra-ui/react';
import { LuShapes } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { InstallPanel } from './install-panel';

export const metadata: Metadata = { title: 'Templates · bmscore' };

export default async function TemplatesPage({
  searchParams,
}: {
  searchParams: Promise<{ workspace?: string }>;
}) {
  const { workspace: requested } = await searchParams;
  const { session, selected } = await resolveOrganisation('/templates');

  const { workspaces } = await api.listWorkspaces(session, selected.organisation_id);

  if (workspaces.length === 0) {
    return (
      <Stack gap={6}>
        <PageHeader title="Templates" />
        <EmptyState
          icon={<LuShapes />}
          title="No workspace to install into"
          description="A template installs its tables, agent and automation into one workspace, and you are not a member of any yet."
        />
      </Stack>
    );
  }

  // The requested key is a display choice, not authorisation: it is only honoured if
  // it appears in the list the API just returned.
  const target =
    workspaces.find((workspace) => workspace.key === requested) ??
    workspaces.find((workspace) => workspace.is_default) ??
    workspaces[0]!;

  const { templates } = await api.listTemplates(session, selected.organisation_id, target.key);
  const canInstall = selected.role === 'owner' || selected.role === 'admin';

  return (
    <Stack gap={6}>
      <PageHeader
        title="Templates"
        description="A template installs a set of tables, an agent and an automation into a workspace. Everything it creates is ordinary and editable afterwards."
      />
      <InstallPanel
        templates={templates}
        workspaces={workspaces}
        selectedWorkspaceKey={target.key}
        canInstall={canInstall}
      />
    </Stack>
  );
}
