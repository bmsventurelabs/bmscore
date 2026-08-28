import type { Metadata } from 'next';
import { Card, DataList, Stack, Text } from '@chakra-ui/react';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { GeneralForm } from './general-form';

export const metadata: Metadata = { title: 'Organisation settings · bmscore' };

export default async function GeneralSettingsPage() {
  const { session, selected } = await resolveOrganisation('/settings');
  const detail = await api.getOrganisation(session, selected.organisation_id);
  const canAdminister = detail.role === 'owner' || detail.role === 'admin';

  return (
    <Stack gap={4}>
      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Name</Card.Title>
          <Card.Description>
            {canAdminister
              ? 'What this organisation is called across the app.'
              : 'Only an owner or administrator can rename this organisation.'}
          </Card.Description>
        </Card.Header>
        <Card.Body>
          <GeneralForm name={detail.organisation.name} disabled={!canAdminister} />
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Isolation</Card.Title>
          <Card.Description>
            This organisation has its own database, its own login role and its own storage
            bucket. Nothing in it is shared with any other organisation.
          </Card.Description>
        </Card.Header>
        <Card.Body>
          <DataList.Root orientation="horizontal" size="sm">
            <DataList.Item>
              <DataList.ItemLabel>Region</DataList.ItemLabel>
              <DataList.ItemValue>{detail.tenant.region}</DataList.ItemValue>
            </DataList.Item>
            <DataList.Item>
              <DataList.ItemLabel>Infrastructure</DataList.ItemLabel>
              <DataList.ItemValue>
                {detail.tenant.infra_mode === 'dedicated'
                  ? 'A database cluster of its own'
                  : 'A database of its own, on a shared cluster'}
              </DataList.ItemValue>
            </DataList.Item>
            <DataList.Item>
              <DataList.ItemLabel>Schema version</DataList.ItemLabel>
              <DataList.ItemValue>{detail.tenant.schema_version}</DataList.ItemValue>
            </DataList.Item>
          </DataList.Root>
          {/*
            Which *kind* of infrastructure, never which cluster: the identifier, the
            endpoint and the secret reference all stay server-side.
          */}
          <Text mt={3} fontSize="xs" color="fg.muted">
            Identifiers and endpoints are deliberately not shown — they are infrastructure
            detail and never reach the browser.
          </Text>
        </Card.Body>
      </Card.Root>
    </Stack>
  );
}
