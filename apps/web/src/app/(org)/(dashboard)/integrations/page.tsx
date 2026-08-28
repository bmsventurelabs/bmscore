import type { Metadata } from 'next';
import { Stack } from '@chakra-ui/react';
import { LuPlug } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { resolveOrganisation } from '@/lib/server/organisation';

export const metadata: Metadata = { title: 'Integrations · bmscore' };

/**
 * Integrations has a menu item and no implementation, and this page says so.
 *
 * There is no integration subsystem anywhere in the platform — no outbound connectors,
 * no inbound webhooks, no third-party auth. Rendering a plausible-looking list of
 * providers that cannot be connected would be worse than an honest blank: it would
 * invite someone to plan work around a capability that does not exist.
 *
 * What the platform *does* have, and what belongs here when it is exposed, is
 * cross-workspace collection sharing (`/api/organisations/:id/shares`) — a real backend
 * feature with no UI yet.
 */
export default async function IntegrationsPage() {
  await resolveOrganisation('/integrations');

  return (
    <Stack gap={6}>
      <PageHeader
        title="Integrations"
        description="Connections between this organisation and systems outside it."
      />
      <EmptyState
        icon={<LuPlug />}
        title="No integrations available yet"
        description="The platform does not ship any integrations at the moment — no outbound connectors and no inbound webhooks. Agents and automations currently work entirely against data held in this organisation."
      />
    </Stack>
  );
}
