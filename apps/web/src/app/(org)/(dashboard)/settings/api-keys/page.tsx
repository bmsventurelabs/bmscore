import type { Metadata } from 'next';
import { Card, Stack, Text } from '@chakra-ui/react';
import { ApiRequestError, api, type ApiKeyView } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { KeysPanel } from './keys-panel';

export const metadata: Metadata = { title: 'API keys · bmscore' };

export default async function ApiKeysPage() {
  const { session, selected } = await resolveOrganisation('/settings/api-keys');
  const canAdminister = selected.role === 'owner' || selected.role === 'admin';

  if (!canAdminister) {
    return (
      <Card.Root>
        <Card.Body>
          <Stack gap={2}>
            <Text fontWeight="medium">API keys are managed by owners and administrators.</Text>
            <Text fontSize="sm" color="fg.muted">
              A key can do whatever the person who made it can do, so creating one is an
              administrative act.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>
    );
  }

  let apiKeys: ApiKeyView[] = [];
  try {
    apiKeys = (await api.listApiKeys(session, selected.organisation_id)).api_keys;
  } catch (error) {
    if (!(error instanceof ApiRequestError)) throw error;
  }

  return <KeysPanel apiKeys={apiKeys} canCreateAdmin={selected.role === 'owner'} />;
}
