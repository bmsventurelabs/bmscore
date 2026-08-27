import type { Metadata } from 'next';
import NextLink from 'next/link';
import { Button, Card, DataList, SimpleGrid, Stack, Text } from '@chakra-ui/react';
import { LuPlus } from 'react-icons/lu';
import { PageHeader } from '@/components/page-header';
import { StatusBadge } from '@/components/status-badge';
import { ApiRequestError, api, type UsageView } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
import { personLabel } from '@/lib/people';
import { OrganisationList } from './organisation-list';

export const metadata: Metadata = { title: 'Account · bmscore' };

function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = value / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit += 1;
  }
  return `${n.toFixed(1)} ${units[unit]}`;
}

export default async function AccountPage() {
  const { session, organisations, selected } = await resolveOrganisation('/account');

  const [detail, profile] = await Promise.all([
    api.getOrganisation(session, selected.organisation_id),
    resolveProfile(session),
  ]);

  // Usage is metered daily and may not exist yet on the organisation's first day. A
  // missing row is normal, not an error — but a genuine failure should still surface,
  // so only the 404 is swallowed.
  let usage: UsageView | null = null;
  try {
    usage = (await api.getUsage(session, selected.organisation_id)).usage;
  } catch (error) {
    if (!(error instanceof ApiRequestError) || error.status !== 404) throw error;
  }

  return (
    <Stack gap={6}>
      <PageHeader
        title="Account"
        description={`${selected.name} · signed in as ${personLabel(profile)}`}
      />

      <SimpleGrid columns={{ base: 1, lg: 2 }} gap={4}>
        <Card.Root>
          <Card.Header>
            <Card.Title fontSize="md">Plan</Card.Title>
          </Card.Header>
          <Card.Body>
            <DataList.Root orientation="horizontal" size="sm">
              <DataList.Item>
                <DataList.ItemLabel>Plan</DataList.ItemLabel>
                <DataList.ItemValue>{detail.tenant.plan_name}</DataList.ItemValue>
              </DataList.Item>
              <DataList.Item>
                <DataList.ItemLabel>Status</DataList.ItemLabel>
                <DataList.ItemValue>
                  <StatusBadge status={detail.tenant.plan_status} />
                </DataList.ItemValue>
              </DataList.Item>
              <DataList.Item>
                <DataList.ItemLabel>Your role</DataList.ItemLabel>
                <DataList.ItemValue>{detail.role}</DataList.ItemValue>
              </DataList.Item>
              <DataList.Item>
                <DataList.ItemLabel>Infrastructure</DataList.ItemLabel>
                <DataList.ItemValue>{detail.tenant.infra_mode}</DataList.ItemValue>
              </DataList.Item>
              <DataList.Item>
                <DataList.ItemLabel>Region</DataList.ItemLabel>
                <DataList.ItemValue>{detail.tenant.region}</DataList.ItemValue>
              </DataList.Item>
              <DataList.Item>
                <DataList.ItemLabel>Schema version</DataList.ItemLabel>
                <DataList.ItemValue>{detail.tenant.schema_version}</DataList.ItemValue>
              </DataList.Item>
            </DataList.Root>
          </Card.Body>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title fontSize="md">Usage</Card.Title>
            <Card.Description>
              {usage ? `Metered for ${usage.usage_date}.` : 'Metered daily.'}
            </Card.Description>
          </Card.Header>
          <Card.Body>
            {usage ? (
              <DataList.Root orientation="horizontal" size="sm">
                <DataList.Item>
                  <DataList.ItemLabel>Agent runs</DataList.ItemLabel>
                  <DataList.ItemValue>{usage.agent_runs.toLocaleString()}</DataList.ItemValue>
                </DataList.Item>
                <DataList.Item>
                  <DataList.ItemLabel>Automation runs</DataList.ItemLabel>
                  <DataList.ItemValue>{usage.workflow_runs.toLocaleString()}</DataList.ItemValue>
                </DataList.Item>
                <DataList.Item>
                  <DataList.ItemLabel>Records written</DataList.ItemLabel>
                  <DataList.ItemValue>{usage.records_written.toLocaleString()}</DataList.ItemValue>
                </DataList.Item>
                <DataList.Item>
                  <DataList.ItemLabel>Storage</DataList.ItemLabel>
                  <DataList.ItemValue>{bytes(usage.storage_bytes)}</DataList.ItemValue>
                </DataList.Item>
                <DataList.Item>
                  <DataList.ItemLabel>Tokens</DataList.ItemLabel>
                  <DataList.ItemValue>
                    {(usage.input_tokens + usage.output_tokens).toLocaleString()}
                  </DataList.ItemValue>
                </DataList.Item>
              </DataList.Root>
            ) : (
              <Text fontSize="sm" color="fg.muted">
                No usage recorded yet. Figures appear once the day&apos;s activity is aggregated.
              </Text>
            )}
          </Card.Body>
        </Card.Root>
      </SimpleGrid>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Organisations</Card.Title>
          <Card.Description>
            Each organisation has its own database, storage and members. Nothing is shared between
            them.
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
    </Stack>
  );
}
