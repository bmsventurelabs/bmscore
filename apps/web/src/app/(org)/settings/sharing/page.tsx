import type { Metadata } from 'next';
import { Card, Stack, Text } from '@chakra-ui/react';
import { ApiRequestError, api, type ShareView } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { SharingPanel, type ShareableCollection } from './sharing-panel';

export const metadata: Metadata = { title: 'Sharing · bmscore' };

export default async function SharingSettingsPage() {
  const { session, selected } = await resolveOrganisation('/settings/sharing');
  const canAdminister = selected.role === 'owner' || selected.role === 'admin';

  const { workspaces } = await api.listWorkspaces(session, selected.organisation_id);

  // Listing shares needs the schema roles, which is owner/admin. A member gets the
  // explanation below instead of a 403 page.
  if (!canAdminister) {
    return (
      <Card.Root>
        <Card.Body>
          <Stack gap={2}>
            <Text fontWeight="medium">Sharing is managed by owners and administrators.</Text>
            <Text fontSize="sm" color="fg.muted">
              A share crosses a boundary between two workspaces, so granting one needs authority
              over both sides.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>
    );
  }

  const [shares, collections] = await Promise.all([
    api
      .listShares(session, selected.organisation_id)
      .then((result) => result.shares)
      .catch((error: unknown) => {
        if (error instanceof ApiRequestError) return [] as ShareView[];
        throw error;
      }),

    // One request per workspace: there is no cross-workspace collection listing, and
    // inventing one for a settings page would be a wider API change than the page is
    // worth. System collections are excluded — sharing `core.approvals` is not a thing
    // anybody means to do.
    Promise.all(
      workspaces.map(async (workspace) => {
        const result = await api
          .listCollections(session, selected.organisation_id, workspace.key)
          .catch((error: unknown) => {
            if (error instanceof ApiRequestError) return { collections: [] };
            throw error;
          });

        return result.collections
          .filter((collection) => !collection.is_system)
          .map(
            (collection): ShareableCollection => ({
              id: collection.id,
              key: collection.key,
              name: collection.name,
              workspaceKey: workspace.key,
            }),
          );
      }),
    ).then((lists) => lists.flat()),
  ]);

  return (
    <SharingPanel
      shares={shares}
      collections={collections}
      workspaces={workspaces}
      canAdminister={canAdminister}
    />
  );
}
