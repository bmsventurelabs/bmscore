import type { Metadata } from 'next';
import { Card } from '@chakra-ui/react';
import { availableTimezones } from '@/lib/format';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
import { PreferencesForm } from './preferences-form';

export const metadata: Metadata = { title: 'Preferences · bmscore' };

export default async function PreferencesPage() {
  const { session } = await resolveOrganisation('/account/preferences');
  const profile = await resolveProfile(session);

  // Enumerated on the server: the list is several hundred zones and identical for every
  // request, so shipping it in the RSC payload once beats every browser computing it.
  const timezones = availableTimezones();

  return (
    <Card.Root>
      <Card.Header>
        <Card.Title fontSize="md">Language, dates and notifications</Card.Title>
        <Card.Description>Yours alone — they follow you into every organisation.</Card.Description>
      </Card.Header>
      <Card.Body>
        <PreferencesForm
          preferences={{
            locale: profile.preferences.locale,
            timezone: profile.preferences.timezone,
            date_format: profile.preferences.date_format,
          }}
          notifications={profile.preferences.notifications ?? {}}
          timezones={timezones}
        />
      </Card.Body>
    </Card.Root>
  );
}
