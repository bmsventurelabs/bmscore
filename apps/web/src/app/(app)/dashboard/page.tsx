import type { Metadata } from 'next';
import { Alert, Card, Heading, Spinner, Stack, Text } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { ProvisioningPoller } from './provisioning-poller';

export const metadata: Metadata = { title: 'Home · bmscore' };

export default async function DashboardPage() {
  const { selected } = await resolveOrganisation('/dashboard');

  return (
    <Stack gap={6}>
      <Stack gap={1}>
        <Heading as="h1" size="xl">
          {selected.name}
        </Heading>
        <Text fontSize="sm" color="fg.muted">
          Signed in as {selected.role}
        </Text>
      </Stack>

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
        <Card.Root>
          <Card.Header>
            <Card.Title>Your organisation is ready</Card.Title>
            <Card.Description>
              Records, assistants and workflows will appear here as they are built.
            </Card.Description>
          </Card.Header>
        </Card.Root>
      )}
    </Stack>
  );
}
