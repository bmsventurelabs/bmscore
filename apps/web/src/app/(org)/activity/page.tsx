import type { Metadata } from 'next';
import NextLink from 'next/link';
import { Card, Link as ChakraLink, Stack, Table, Text } from '@chakra-ui/react';
import { LuActivity } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { FormAlert } from '@/components/form-alert';
import { PageHeader } from '@/components/page-header';
import { StatusBadge } from '@/components/status-badge';
import { formatInstant } from '@/lib/format';
import { api } from '@/lib/server/api';
import { flatten, fanOutWorkspaces } from '@/lib/server/fan-out';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';

export const metadata: Metadata = { title: 'Activity · bmscore' };

export default async function ActivityPage() {
  const { session, selected } = await resolveOrganisation('/activity');
  // A Server Component already holds the profile, so it formats directly rather than
  // reaching for the client context — see `display-preferences.tsx`.
  const profile = await resolveProfile(session);
  const when = (iso: string) => formatInstant(iso, profile.preferences);
  const { workspaces } = await api.listWorkspaces(session, selected.organisation_id);

  const result = await fanOutWorkspaces(workspaces, async (workspaceKey) => {
    const { runs } = await api.listWorkflowRuns(session, selected.organisation_id, workspaceKey);
    return runs;
  });

  // Sorted across workspaces, newest first — the whole point of aggregating.
  const runs = flatten(result).sort(
    (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
  );

  return (
    <Stack gap={6}>
      <PageHeader
        title="Activity"
        description="Automation runs across every workspace you can reach."
      />

      {result.failed.length > 0 ? (
        <FormAlert status="info">
          Could not load runs for {result.failed.join(', ')}. Everything else is shown below.
        </FormAlert>
      ) : null}

      {runs.length === 0 ? (
        <EmptyState
          icon={<LuActivity />}
          title="No automation runs yet"
          description="Runs appear here once an automation is triggered — manually, on a schedule, or by a record changing."
        />
      ) : (
        <Card.Root>
          <Table.ScrollArea>
            <Table.Root size="sm" stickyHeader interactive>
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Automation</Table.ColumnHeader>
                  <Table.ColumnHeader>Workspace</Table.ColumnHeader>
                  <Table.ColumnHeader>Trigger</Table.ColumnHeader>
                  <Table.ColumnHeader>Status</Table.ColumnHeader>
                  <Table.ColumnHeader>Started</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {runs.map((run) => (
                  <Table.Row key={`${run._workspace.key}:${run.id}`}>
                    <Table.Cell>
                      <ChakraLink asChild fontWeight="medium">
                        <NextLink
                          href={`/activity/${encodeURIComponent(run._workspace.key)}/${run.id}`}
                        >
                          {run.workflowKey}
                        </NextLink>
                      </ChakraLink>
                      <Text fontSize="xs" color="fg.muted">
                        v{run.workflowVersion}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Text fontSize="sm">{run._workspace.name}</Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Text fontSize="sm" color="fg.muted" fontFamily="mono">
                        {run.triggerType ?? '—'}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      <StatusBadge status={run.status} />
                    </Table.Cell>
                    <Table.Cell>
                      <Text fontSize="sm" color="fg.muted">
                        {when(run.startedAt)}
                      </Text>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Table.ScrollArea>
        </Card.Root>
      )}
    </Stack>
  );
}
