import type { Metadata } from 'next';
import { Badge, Card, Stack, Table, Text } from '@chakra-ui/react';
import { LuScrollText } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { ApiRequestError, api, type AuditEventView } from '@/lib/server/api';
import { formatInstant } from '@/lib/format';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveDirectory, resolveProfile } from '@/lib/server/profile';
import { labelFor } from '@/lib/people';

export const metadata: Metadata = { title: 'Security log · bmscore' };

/**
 * The read side of `core.audit_events`, which has been written since migration `0001`
 * and read by nothing until now.
 *
 * **Called the security log, not "activity".** `/activity` already means workflow runs
 * in this product; two pages with the same name would be a coin flip for anybody looking
 * for either.
 *
 * Actors are rendered through the same directory every other screen uses, so a row shows
 * a person rather than a Cognito `sub` — the gap Stage 1 closed everywhere except here,
 * because here there was nothing to close it in.
 */
export default async function SecurityLogPage({
  searchParams,
}: {
  searchParams: Promise<{ action?: string }>;
}) {
  const { action } = await searchParams;
  const { session, selected } = await resolveOrganisation('/settings/security-log');
  const canAdminister = selected.role === 'owner' || selected.role === 'admin';

  if (!canAdminister) {
    return (
      <Card.Root>
        <Card.Body>
          <Stack gap={2}>
            <Text fontWeight="medium">The security log is read by owners and administrators.</Text>
            <Text fontSize="sm" color="fg.muted">
              It records every schema change and every record mutation in this organisation,
              including who made it.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>
    );
  }

  let events: AuditEventView[] = [];
  try {
    const result = await api.getSecurityLog(session, selected.organisation_id, {
      ...(action ? { action } : {}),
    });
    events = result.events;
  } catch (error) {
    if (!(error instanceof ApiRequestError)) throw error;
  }

  const [people, profile] = await Promise.all([
    resolveDirectory(session, selected.organisation_id),
    resolveProfile(session),
  ]);

  return (
    <Stack gap={4}>
      <PageHeader
        title="Security log"
        description="Every schema change and record mutation, with who made it. Distinct from Activity, which is workflow runs."
      />

      {events.length === 0 ? (
        <EmptyState
          icon={<LuScrollText />}
          title="Nothing recorded yet"
          description="Changes to tables, fields and records appear here as they happen."
        />
      ) : (
        <Card.Root>
          <Card.Body>
            <Table.Root size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>When</Table.ColumnHeader>
                  <Table.ColumnHeader>Who</Table.ColumnHeader>
                  <Table.ColumnHeader>What</Table.ColumnHeader>
                  <Table.ColumnHeader>Where</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {events.map((event) => (
                  <Table.Row key={event.id}>
                    <Table.Cell width="13rem">
                      <Text fontSize="xs" color="fg.muted">
                        {formatInstant(event.created_at, profile.preferences)}
                      </Text>
                    </Table.Cell>
                    <Table.Cell width="12rem">
                      <Text fontSize="sm">
                        {/*
                          `erased:` actors are the pseudonyms an erasure leaves behind.
                          Shown as such rather than as an unrecognised id, because the
                          two mean very different things to somebody reconstructing an
                          incident.
                        */}
                        {event.actor_id === null
                          ? event.actor_type
                          : event.actor_id.startsWith('erased:')
                            ? 'Erased user'
                            : labelFor(people, event.actor_id)}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge size="sm" variant="subtle">
                        {event.action}
                      </Badge>{' '}
                      <Text as="span" fontSize="sm" color="fg.muted">
                        {event.resource_id ?? ''}
                      </Text>
                    </Table.Cell>
                    <Table.Cell width="10rem">
                      <Text fontSize="xs" color="fg.muted">
                        {event.workspace ?? '—'}
                      </Text>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Card.Body>
        </Card.Root>
      )}
    </Stack>
  );
}
