import type { Metadata } from 'next';
import { Badge, Box, Flex, Stack, Table, Text } from '@chakra-ui/react';
import { LuPlug } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export const metadata: Metadata = { title: 'Integrations · bmscore' };

/**
 * Connections between this organisation and systems outside it.
 *
 * Organisation-scoped, not workspace-scoped, and that is the shape of the thing rather
 * than a routing convenience: a Xero connection belongs to the business, so two
 * departments asking the same Xero organisation for the same invoice must not need two
 * authorisations. What *is* per workspace is the grant — which agent may call which
 * operation — and that lives on the agent's Access tab, where the rest of its reach is.
 *
 * The note this page has carried since it was a placeholder is still right and still
 * belongs here: cross-workspace collection sharing (`/api/organisations/:id/shares`) is a
 * real backend feature with no UI, and this is the page it goes on. It is not built here,
 * and saying so is better than a tab that implies it might be.
 */
export default async function IntegrationsPage() {
  const { session, selected } = await resolveOrganisation('/integrations');

  // Tolerates failure: connectors are opt-in per stage, so a deployment with no egress
  // service answers 503 here, and "none available" is the honest thing to render.
  const connectors = await api
    .listConnectors(session, selected.organisation_id)
    .then((result) => result.connectors)
    .catch(() => []);

  return (
    <Stack gap={6}>
      <PageHeader
        title="Integrations"
        description="Connections between this organisation and systems outside it."
      />

      {connectors.length === 0 ? (
        <EmptyState
          icon={<LuPlug />}
          title="No connectors are enabled for this deployment"
          description="Connectors are switched on per environment, so nothing here can be connected yet. When one is enabled it appears in this list, and an administrator authorises it once for the whole organisation."
        />
      ) : (
        <Table.Root size="sm" variant="outline">
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeader>System</Table.ColumnHeader>
              <Table.ColumnHeader>What it can be asked for</Table.ColumnHeader>
              <Table.ColumnHeader>Status</Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {connectors.map((connector) => (
              <Table.Row key={connector.key}>
                <Table.Cell>
                  <Text fontSize="sm" fontWeight="medium">
                    {connector.label}
                  </Text>
                </Table.Cell>
                <Table.Cell>
                  <Text fontSize="sm" color="fg.muted">
                    {connector.operations.map((operation) => operation.label).join(', ')}
                  </Text>
                  {connector.operations.some((operation) => operation.action === 'write') ? (
                    <Text fontSize="xs" color="fg.muted">
                      Includes operations that write to {connector.label}.
                    </Text>
                  ) : null}
                </Table.Cell>
                <Table.Cell>
                  {connector.connection ? (
                    <Stack gap={0}>
                      <Badge colorPalette="green" size="sm" width="fit-content">
                        Connected
                      </Badge>
                      {connector.connection.remoteName ? (
                        <Text fontSize="xs" color="fg.muted">
                          {connector.connection.remoteName}
                        </Text>
                      ) : null}
                    </Stack>
                  ) : (
                    <Badge size="sm">Not connected</Badge>
                  )}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Root>
      )}

      {/*
        Connecting is deliberately not a button here yet: the OAuth round trip needs a
        redirect URI registered with each provider per environment, which is operator
        configuration rather than something this page can arrange. The API routes exist
        (`POST .../connectors/:key/authorize`), so this is a screen away rather than a
        subsystem away — and an empty button that fails on click would be the stub this
        codebase keeps refusing to ship.
      */}
      <Box borderTopWidth="1px" pt={4}>
        <Flex direction="column" gap={1}>
          <Text fontSize="sm" fontWeight="medium">
            Not here yet
          </Text>
          <Text fontSize="sm" color="fg.muted">
            Sharing a collection with another workspace is a real capability with no screen of its
            own, and this is where it belongs. Until it has one, shares are managed through the API.
          </Text>
        </Flex>
      </Box>
    </Stack>
  );
}
