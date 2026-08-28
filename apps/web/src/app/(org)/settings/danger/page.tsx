import type { Metadata } from 'next';
import { Card, Stack, Text } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { LeaveOrganisationForm } from './leave-form';

export const metadata: Metadata = { title: 'Danger zone · bmscore' };

export default async function DangerZonePage() {
  const { selected } = await resolveOrganisation('/settings/danger');

  return (
    <Stack gap={4}>
      <Card.Root borderColor="border.error">
        <Card.Header>
          <Card.Title fontSize="md" color="fg.error">
            Leave this organisation
          </Card.Title>
        </Card.Header>
        <Card.Body>
          <LeaveOrganisationForm organisationName={selected.name} />
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Deleting an organisation</Card.Title>
        </Card.Header>
        <Card.Body>
          {/*
            Deliberately not a button, and deliberately explained rather than omitted.
            Deleting an organisation means tearing down a database, a login role and a
            storage bucket — and on a shared cluster it is entangled with neighbours it
            cannot be rewound without. That belongs with the workspace-deletion question
            rather than arriving as a side effect of a settings page.
          */}
          <Stack gap={2}>
            <Text fontSize="sm" color="fg.muted">
              There is no delete button, on purpose. Removing an organisation destroys a
              database, a login role and a storage bucket, and the recovery window for all
              three is fourteen days — after which nothing brings the data back.
            </Text>
            <Text fontSize="sm" color="fg.muted">
              Until that has a considered answer, it stays an operator action. Ask, and it can
              be done deliberately rather than in one click.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>
    </Stack>
  );
}
