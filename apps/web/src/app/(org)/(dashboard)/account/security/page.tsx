import type { Metadata } from 'next';
import { Card, Stack, Text } from '@chakra-ui/react';
import { FormAlert } from '@/components/form-alert';
import { ApiRequestError, api, type SecurityView } from '@/lib/server/api';
import { requireSession } from '@/lib/server/guard';
import { SecurityPanel } from './security-panel';

export const metadata: Metadata = { title: 'Security · bmscore' };

export default async function SecurityPage() {
  const session = await requireSession('/account/security');

  // Read from Cognito, not the projection: `email_verified` and `mfa_enabled` are the
  // two facts on this page that must not be answered from a copy that is allowed to lag.
  let security: SecurityView | null = null;
  let unavailable: string | null = null;

  try {
    security = (await api.getSecurity(session)).security;
  } catch (error) {
    if (error instanceof ApiRequestError) {
      unavailable = error.message;
    } else {
      throw error;
    }
  }

  if (!security) {
    return (
      <Card.Root>
        <Card.Body>
          <Stack gap={3}>
            <FormAlert status="info">{unavailable}</FormAlert>
            {/*
              Reached only when Cognito itself is unreachable — the page below renders
              fine in local development, and each individual operation is what refuses
              there, with the dev shim saying so in its own words. Faking a successful
              password change would teach somebody the page works when it has done
              nothing, which is the failure mode this whole surface must not have.
            */}
            <Text fontSize="sm" color="fg.muted">
              Passwords, email changes and two-factor authentication are read from Cognito
              directly. Try again in a moment.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>
    );
  }

  return <SecurityPanel security={security} />;
}
