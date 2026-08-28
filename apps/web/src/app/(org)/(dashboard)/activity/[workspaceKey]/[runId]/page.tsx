import type { Metadata } from 'next';
import NextLink from 'next/link';
import { notFound } from 'next/navigation';
import { Button, Card, Code, DataList, Flex, Heading, Stack, Table, Text } from '@chakra-ui/react';
import { LuArrowLeft } from 'react-icons/lu';
import { PageHeader } from '@/components/page-header';
import { StatusBadge } from '@/components/status-badge';
import { formatInstant } from '@/lib/format';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveDirectory, resolveProfile } from '@/lib/server/profile';
import { labelFor } from '@/lib/people';

export const metadata: Metadata = { title: 'Run · bmscore' };

function pretty(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value, null, 2);
}

export default async function RunDetailPage({
  params,
}: {
  params: Promise<{ workspaceKey: string; runId: string }>;
}) {
  const { workspaceKey, runId } = await params;
  const { session, selected } = await resolveOrganisation('/activity');
  const profile = await resolveProfile(session);
  const when = (iso: string | null) => formatInstant(iso, profile.preferences);

  // The workspace key in the URL is a request, not authorisation. An unreachable
  // workspace 404s at the API, and that becomes this page's 404 — never a redirect
  // into some other workspace's run.
  let detail;
  try {
    detail = await api.getWorkflowRun(session, selected.organisation_id, workspaceKey, runId);
  } catch (error) {
    if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
      notFound();
    }
    throw error;
  }

  const { run, approvals, waits, agent_runs: agentRuns } = detail;
  // Only fetched when there is somebody to name. An approvals table is the one place on
  // this page that carries a user id.
  const people =
    approvals.length > 0 ? await resolveDirectory(session, selected.organisation_id) : {};
  const input = pretty(run.input);
  const output = pretty(run.output);

  return (
    <Stack gap={6}>
      <Button asChild variant="ghost" size="sm" alignSelf="flex-start">
        <NextLink href="/activity">
          <LuArrowLeft /> Activity
        </NextLink>
      </Button>

      <PageHeader
        title={run.workflowKey}
        description={`Run ${run.id} · version ${run.workflowVersion}`}
        actions={<StatusBadge status={run.status} size="md" />}
      />

      <Card.Root>
        <Card.Body>
          <DataList.Root orientation="horizontal" size="sm">
            <DataList.Item>
              <DataList.ItemLabel>Trigger</DataList.ItemLabel>
              <DataList.ItemValue>{run.triggerType ?? '—'}</DataList.ItemValue>
            </DataList.Item>
            <DataList.Item>
              <DataList.ItemLabel>Started</DataList.ItemLabel>
              <DataList.ItemValue>{when(run.startedAt)}</DataList.ItemValue>
            </DataList.Item>
            <DataList.Item>
              <DataList.ItemLabel>Finished</DataList.ItemLabel>
              <DataList.ItemValue>{when(run.finishedAt)}</DataList.ItemValue>
            </DataList.Item>
            {run.error ? (
              <DataList.Item>
                <DataList.ItemLabel>Error</DataList.ItemLabel>
                <DataList.ItemValue color="fg.error">{run.error}</DataList.ItemValue>
              </DataList.Item>
            ) : null}
          </DataList.Root>
        </Card.Body>
      </Card.Root>

      {input || output ? (
        <Flex gap={4} direction={{ base: 'column', lg: 'row' }}>
          {input ? (
            <Card.Root flex="1" minW={0}>
              <Card.Header>
                <Card.Title fontSize="sm">Input</Card.Title>
              </Card.Header>
              <Card.Body>
                <Code
                  display="block"
                  whiteSpace="pre"
                  overflowX="auto"
                  p={3}
                  fontSize="xs"
                  width="full"
                >
                  {input}
                </Code>
              </Card.Body>
            </Card.Root>
          ) : null}
          {output ? (
            <Card.Root flex="1" minW={0}>
              <Card.Header>
                <Card.Title fontSize="sm">Output</Card.Title>
              </Card.Header>
              <Card.Body>
                <Code
                  display="block"
                  whiteSpace="pre"
                  overflowX="auto"
                  p={3}
                  fontSize="xs"
                  width="full"
                >
                  {output}
                </Code>
              </Card.Body>
            </Card.Root>
          ) : null}
        </Flex>
      ) : null}

      {approvals.length > 0 ? (
        <Stack gap={2}>
          <Heading size="sm">Approvals</Heading>
          <Card.Root>
            <Table.Root size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Step</Table.ColumnHeader>
                  <Table.ColumnHeader>Title</Table.ColumnHeader>
                  <Table.ColumnHeader>Status</Table.ColumnHeader>
                  <Table.ColumnHeader>Decided by</Table.ColumnHeader>
                  <Table.ColumnHeader>Decided</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {approvals.map((approval) => (
                  <Table.Row key={approval.id}>
                    <Table.Cell fontFamily="mono" fontSize="xs">
                      {approval.step_id ?? '—'}
                    </Table.Cell>
                    <Table.Cell>{approval.title}</Table.Cell>
                    <Table.Cell>
                      <StatusBadge status={approval.status} />
                    </Table.Cell>
                    <Table.Cell fontSize="sm">
                      {approval.decided_by ? labelFor(people, approval.decided_by) : '—'}
                    </Table.Cell>
                    <Table.Cell fontSize="sm" color="fg.muted">
                      {when(approval.decided_at)}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Card.Root>
        </Stack>
      ) : null}

      {waits.length > 0 ? (
        <Stack gap={2}>
          <Heading size="sm">Waiting on</Heading>
          <Card.Root>
            <Table.Root size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Step</Table.ColumnHeader>
                  <Table.ColumnHeader>Condition</Table.ColumnHeader>
                  <Table.ColumnHeader>Status</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {waits.map((wait) => (
                  <Table.Row key={wait.id}>
                    <Table.Cell fontFamily="mono" fontSize="xs">
                      {wait.step_id}
                    </Table.Cell>
                    <Table.Cell fontFamily="mono" fontSize="xs">
                      {wait.wait_key ?? wait.wait_type}
                    </Table.Cell>
                    <Table.Cell>
                      <StatusBadge status={wait.status} />
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Card.Root>
        </Stack>
      ) : null}

      {agentRuns.length > 0 ? (
        <Stack gap={2}>
          <Heading size="sm">Agent steps</Heading>
          <Card.Root>
            <Table.Root size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Model</Table.ColumnHeader>
                  <Table.ColumnHeader>Status</Table.ColumnHeader>
                  <Table.ColumnHeader textAlign="end">Tokens</Table.ColumnHeader>
                  <Table.ColumnHeader>Started</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {agentRuns.map((agentRun) => (
                  <Table.Row key={agentRun.id}>
                    <Table.Cell fontFamily="mono" fontSize="xs">
                      {agentRun.model}
                    </Table.Cell>
                    <Table.Cell>
                      <StatusBadge status={agentRun.status} />
                    </Table.Cell>
                    <Table.Cell textAlign="end" fontSize="sm">
                      {agentRun.total_tokens.toLocaleString()}
                      <Text as="span" color="fg.muted" fontSize="xs">
                        {' '}
                        ({agentRun.input_tokens.toLocaleString()} in /{' '}
                        {agentRun.output_tokens.toLocaleString()} out)
                      </Text>
                    </Table.Cell>
                    <Table.Cell fontSize="sm" color="fg.muted">
                      {when(agentRun.started_at)}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Card.Root>
        </Stack>
      ) : null}
    </Stack>
  );
}
