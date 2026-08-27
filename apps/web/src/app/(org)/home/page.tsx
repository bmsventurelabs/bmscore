import type { Metadata } from 'next';
import NextLink from 'next/link';
import {
  Alert,
  Button,
  Card,
  LinkBox,
  LinkOverlay,
  SimpleGrid,
  Spinner,
  Stack,
  Text,
} from '@chakra-ui/react';
import { LuArrowRight, LuLayoutGrid, LuShapes } from 'react-icons/lu';
import { PageHeader } from '@/components/page-header';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { ProvisioningPoller } from './provisioning-poller';

export const metadata: Metadata = { title: 'Home · bmscore' };

export default async function HomePage() {
  const { session, selected } = await resolveOrganisation('/home');

  // Only ask for workspaces once the tenant database exists — every workspace route
  // is 503 or worse while provisioning is still running.
  const ready = selected.tenant_status === 'active';
  const workspaces = ready
    ? (await api.listWorkspaces(session, selected.organisation_id)).workspaces
    : [];

  return (
    <Stack gap={6}>
      <PageHeader title={selected.name} description={`Signed in as ${selected.role}`} />

      {selected.tenant_status === 'provisioning' ? (
        <>
          <ProvisioningPoller />
          <Card.Root>
            <Card.Header>
              <Card.Title display="flex" alignItems="center" gap={2}>
                <Spinner size="sm" />
                Setting up your organisation
              </Card.Title>
              <Card.Description>
                We&apos;re creating a dedicated database and file storage for this organisation.
                This usually takes a few minutes — the page updates itself.
              </Card.Description>
            </Card.Header>
          </Card.Root>
        </>
      ) : selected.tenant_status === 'failed' ? (
        <Alert.Root status="error">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>Setup did not complete</Alert.Title>
            <Alert.Description>
              Provisioning for this organisation failed. Please contact support.
            </Alert.Description>
          </Alert.Content>
        </Alert.Root>
      ) : (
        <SimpleGrid columns={{ base: 1, md: 2 }} gap={4}>
          <Card.Root>
            <Card.Header>
              <Card.Title>Workspaces</Card.Title>
              <Card.Description>
                {workspaces.length === 1
                  ? 'One workspace holds your tables, automations and agents.'
                  : `${workspaces.length} workspaces hold your tables, automations and agents.`}
              </Card.Description>
            </Card.Header>
            <Card.Footer>
              <Button asChild variant="outline" size="sm">
                <NextLink href="/workspaces">
                  <LuLayoutGrid /> All workspaces <LuArrowRight />
                </NextLink>
              </Button>
            </Card.Footer>
          </Card.Root>

          <Card.Root>
            <Card.Header>
              <Card.Title>Start from a template</Card.Title>
              <Card.Description>
                A template installs a set of tables, an agent and a workflow into a workspace, all
                editable afterwards.
              </Card.Description>
            </Card.Header>
            <Card.Footer>
              <Button asChild variant="outline" size="sm">
                <NextLink href="/templates">
                  <LuShapes /> Browse templates <LuArrowRight />
                </NextLink>
              </Button>
            </Card.Footer>
          </Card.Root>
        </SimpleGrid>
      )}

      {ready && workspaces.length > 0 ? (
        <Stack gap={2}>
          <Text fontSize="sm" fontWeight="semibold" color="fg.muted">
            Jump back in
          </Text>
          <SimpleGrid columns={{ base: 1, sm: 2, md: 3 }} gap={3}>
            {workspaces.slice(0, 6).map((workspace) => (
              <Card.Root
                key={workspace.key}
                size="sm"
                asChild
                _hover={{ borderColor: 'border.emphasized' }}
              >
                <LinkBox>
                  <Card.Body>
                    <LinkOverlay asChild>
                      <NextLink href={`/w/${encodeURIComponent(workspace.key)}/data`}>
                        <Text fontWeight="medium" truncate>
                          {workspace.name}
                        </Text>
                      </NextLink>
                    </LinkOverlay>
                    <Text fontSize="xs" color="fg.muted" truncate>
                      {workspace.description ?? 'Open workspace'}
                    </Text>
                  </Card.Body>
                </LinkBox>
              </Card.Root>
            ))}
          </SimpleGrid>
        </Stack>
      ) : null}
    </Stack>
  );
}
