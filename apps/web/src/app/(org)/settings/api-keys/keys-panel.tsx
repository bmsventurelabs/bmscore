'use client';

import { useActionState } from 'react';
import {
  Badge,
  Button,
  Card,
  Code,
  Flex,
  Input,
  NativeSelect,
  Stack,
  Table,
  Text,
} from '@chakra-ui/react';
import { LuKeyRound, LuTrash2 } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { FormAlert } from '@/components/form-alert';
import { useDisplayPreferences } from '@/components/display-preferences';
import { formatInstant } from '@/lib/format';
import type { ApiKeyView } from '@/lib/server/api';
import { createApiKeyAction, revokeApiKeyAction, type ApiKeyState } from './actions';

/**
 * API keys, and the one screen in the product that shows a secret.
 *
 * The secret is rendered once, in full, with an explicit statement that it will not be
 * shown again — because it genuinely cannot be. Nothing stores it; the table holds a
 * SHA-256. A UI that quietly implied it could be recovered would send people looking for
 * a button that cannot exist.
 */
export function KeysPanel({
  apiKeys,
  canCreateAdmin,
}: {
  apiKeys: ApiKeyView[];
  canCreateAdmin: boolean;
}) {
  const [state, create, creating] = useActionState<ApiKeyState, FormData>(
    createApiKeyAction,
    {},
  );
  const preferences = useDisplayPreferences();

  const live = apiKeys.filter((key) => !key.revoked);
  const revoked = apiKeys.filter((key) => key.revoked);

  return (
    <Stack gap={4}>
      <Card.Root variant="subtle">
        <Card.Body>
          <Stack gap={2} fontSize="sm" color="fg.muted">
            <Text>
              A key lets a script, a CI job or your own integration call this
              organisation&apos;s API without an interactive sign-in. Send it as{' '}
              <Code fontSize="xs">Authorization: Bearer bmsk_…</Code>
            </Text>
            <Text>
              It acts as <strong>you</strong> — every record it writes and every audit row it
              produces names you, so revoking it later still leaves a readable history. It{' '}
              <strong>cannot</strong> manage members, invitations or other keys.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>

      {state.token ? (
        <Card.Root borderColor="border.emphasized">
          <Card.Header>
            <Card.Title fontSize="md">Copy your key now</Card.Title>
            <Card.Description>
              This is the only time it will be shown. It is not stored anywhere it can be read
              back — if you lose it, revoke it and make another.
            </Card.Description>
          </Card.Header>
          <Card.Body>
            <Code
              display="block"
              p={3}
              fontSize="sm"
              wordBreak="break-all"
              whiteSpace="pre-wrap"
              bg="bg.subtle"
            >
              {state.token}
            </Code>
          </Card.Body>
        </Card.Root>
      ) : null}

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Create a key</Card.Title>
        </Card.Header>
        <Card.Body>
          {state.error ? <FormAlert>{state.error}</FormAlert> : null}

          <form action={create}>
            <Flex gap={3} mt={state.error ? 3 : 0} wrap="wrap" align="flex-end">
              <Stack gap={1} flex="1" minW="14rem">
                <Text fontSize="xs" color="fg.muted">
                  Name
                </Text>
                <Input name="name" size="sm" placeholder="Nightly sync" required />
              </Stack>

              <Stack gap={1} width="9rem">
                <Text fontSize="xs" color="fg.muted">
                  Access
                </Text>
                <NativeSelect.Root size="sm">
                  <NativeSelect.Field name="role" defaultValue="member">
                    <option value="member">Member</option>
                    {/* Never more than the creator has — the API refuses it anyway. */}
                    {canCreateAdmin ? <option value="admin">Administrator</option> : null}
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
              </Stack>

              <Stack gap={1} width="9rem">
                <Text fontSize="xs" color="fg.muted">
                  Expires (days)
                </Text>
                <Input name="expires_in_days" size="sm" inputMode="numeric" placeholder="Never" />
              </Stack>

              <Button type="submit" size="sm" loading={creating}>
                <LuKeyRound /> Create
              </Button>
            </Flex>
          </form>
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Keys</Card.Title>
          <Card.Description>
            Revoking is immediate. A revoked key is kept so the security log can still say
            which one did what.
          </Card.Description>
        </Card.Header>
        <Card.Body>
          {live.length === 0 && revoked.length === 0 ? (
            <EmptyState
              icon={<LuKeyRound />}
              title="No keys yet"
              description="Create one to call this organisation's API from a script."
            />
          ) : (
            <Table.Root size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Name</Table.ColumnHeader>
                  <Table.ColumnHeader width="7rem">Access</Table.ColumnHeader>
                  <Table.ColumnHeader width="13rem">Last used</Table.ColumnHeader>
                  <Table.ColumnHeader width="9rem" textAlign="end" />
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {[...live, ...revoked].map((key) => (
                  <Table.Row key={key.api_key_id} opacity={key.revoked ? 0.55 : 1}>
                    <Table.Cell>
                      <Flex align="center" gap={2}>
                        <Text fontSize="sm" fontWeight="medium">
                          {key.name}
                        </Text>
                        {key.revoked ? (
                          <Badge size="sm" variant="subtle">
                            revoked
                          </Badge>
                        ) : null}
                        {key.expires_at && !key.revoked ? (
                          <Badge size="sm" variant="subtle" colorPalette="orange">
                            expires {key.expires_at.slice(0, 10)}
                          </Badge>
                        ) : null}
                      </Flex>
                      <Text fontSize="xs" color="fg.muted">
                        Acts as {key.created_by_name ?? key.created_by}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge size="sm" variant="subtle">
                        {key.role}
                      </Badge>
                    </Table.Cell>
                    <Table.Cell>
                      <Text fontSize="xs" color="fg.muted">
                        {/*
                          Written at most hourly, so this is deliberately coarse — it
                          answers "is this key dead?" and is not an access log.
                        */}
                        {key.last_used_at
                          ? formatInstant(key.last_used_at, preferences)
                          : 'Never used'}
                      </Text>
                    </Table.Cell>
                    <Table.Cell textAlign="end">
                      {key.revoked ? null : (
                        <form action={revokeApiKeyAction}>
                          <input type="hidden" name="api_key_id" value={key.api_key_id} />
                          <Button type="submit" size="xs" variant="ghost" color="fg.error">
                            <LuTrash2 /> Revoke
                          </Button>
                        </form>
                      )}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          )}
        </Card.Body>
      </Card.Root>
    </Stack>
  );
}
