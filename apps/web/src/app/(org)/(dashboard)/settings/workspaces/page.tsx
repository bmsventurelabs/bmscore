import type { Metadata } from 'next';
import NextLink from 'next/link';
import { Button, Card, Stack, Text } from '@chakra-ui/react';
import { LuLayoutGrid, LuPlus } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { listDirectory } from '@/lib/server/profile';
import { WorkspacesPanel, type WorkspaceDetailRow } from './workspaces-panel';

export const metadata: Metadata = { title: 'Workspaces · bmscore' };

export default async function WorkspaceSettingsPage() {
  const { session, selected } = await resolveOrganisation('/settings/workspaces');
  const canAdminister = selected.role === 'owner' || selected.role === 'admin';

  const [{ workspaces }, directory] = await Promise.all([
    api.listWorkspaces(session, selected.organisation_id),
    listDirectory(session, selected.organisation_id),
  ]);

  // Membership needs workspace-admin, which an organisation owner or admin has
  // implicitly in every workspace — but a plain member does not, and asking would 403
  // per workspace. An empty list degrades to "nobody has been added", which is the same
  // thing the panel shows for a workspace that genuinely has no explicit members.
  const rows: WorkspaceDetailRow[] = await Promise.all(
    workspaces.map(async (workspace) => ({
      workspace,
      members: canAdminister
        ? await api
            .listWorkspaceMembers(session, selected.organisation_id, workspace.key)
            .then((result) => result.members)
            .catch((error: unknown) => {
              if (error instanceof ApiRequestError) return [];
              throw error;
            })
        : [],
    })),
  );

  if (workspaces.length === 0) {
    return (
      <EmptyState
        icon={<LuLayoutGrid />}
        title="No workspaces yet"
        description="A workspace holds its own tables, automations and agents."
      />
    );
  }

  return (
    <Stack gap={4}>
      <Card.Root variant="subtle">
        <Card.Body>
          <Text fontSize="sm" color="fg.muted">
            A workspace divides this organisation into departments. It is an{' '}
            <strong>authorisation boundary</strong> — who may open what — and not an isolation
            boundary: everything here still lives in this organisation&apos;s one database, which
            is what nothing outside the organisation can reach.
          </Text>
        </Card.Body>
      </Card.Root>

      <WorkspacesPanel rows={rows} directory={directory} canAdminister={canAdminister} />

      {canAdminister ? (
        <Button asChild variant="outline" size="sm" alignSelf="flex-start">
          <NextLink href="/workspaces">
            <LuPlus /> Create a workspace
          </NextLink>
        </Button>
      ) : null}
    </Stack>
  );
}
