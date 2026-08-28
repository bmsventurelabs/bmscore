import type { Metadata } from 'next';
import { Card } from '@chakra-ui/react';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
import { ProfileForm } from './profile-form';

export const metadata: Metadata = { title: 'Your account · bmscore' };

export default async function ProfilePage() {
  const { session } = await resolveOrganisation('/account');
  const profile = await resolveProfile(session);

  return (
    <Card.Root>
      <Card.Header>
        <Card.Title fontSize="md">Profile</Card.Title>
        <Card.Description>How you appear to everyone you work with.</Card.Description>
      </Card.Header>
      <Card.Body>
        <ProfileForm displayName={profile.display_name} email={profile.email} />
      </Card.Body>
    </Card.Root>
  );
}
