import type { Metadata } from 'next';
import NextLink from 'next/link';
import { Button, Card } from '@chakra-ui/react';
import { LuPlus } from 'react-icons/lu';
import { resolveOrganisation } from '@/lib/server/organisation';
import { OrganisationList } from './organisation-list';

export const metadata: Metadata = { title: 'Organisations · bmscore' };

/**
 * The organisations this person belongs to.
 *
 * Moved here from the old `/account` unchanged. It belongs to the *person*: which
 * organisations you are in is a fact about you, not about whichever one you happen to
 * be looking at — which is exactly why it survived the split while plan and usage went
 * the other way.
 */
export default async function AccountOrganisationsPage() {
  const { organisations, selected } = await resolveOrganisation('/account/organisations');

  return (
    <Card.Root>
      <Card.Header>
        <Card.Title fontSize="md">Organisations</Card.Title>
        <Card.Description>
          Each has its own database, storage and members. Nothing is shared between them.
        </Card.Description>
      </Card.Header>
      <Card.Body>
        <OrganisationList
          organisations={organisations}
          currentOrganisationId={selected.organisation_id}
        />
      </Card.Body>
      <Card.Footer>
        <Button asChild variant="outline" size="sm">
          <NextLink href="/organisations/new">
            <LuPlus /> New organisation
          </NextLink>
        </Button>
      </Card.Footer>
    </Card.Root>
  );
}
