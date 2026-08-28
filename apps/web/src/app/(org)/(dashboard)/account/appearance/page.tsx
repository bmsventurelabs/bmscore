import type { Metadata } from 'next';
import { Card } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
import { AppearanceForm } from './appearance-form';

export const metadata: Metadata = { title: 'Appearance · bmscore' };

export default async function AppearancePage() {
  const { session } = await resolveOrganisation('/account/appearance');
  const profile = await resolveProfile(session);

  return (
    <Card.Root>
      <Card.Header>
        <Card.Title fontSize="md">Theme</Card.Title>
        <Card.Description>Applies immediately, and is remembered on your account.</Card.Description>
      </Card.Header>
      <Card.Body>
        <AppearanceForm stored={profile.preferences.theme} />
      </Card.Body>
    </Card.Root>
  );
}
