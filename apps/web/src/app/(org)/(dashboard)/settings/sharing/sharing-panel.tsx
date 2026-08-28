'use client';

import { useActionState, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  Flex,
  NativeSelect,
  Stack,
  Table,
  Text,
} from '@chakra-ui/react';
import { LuArrowRight, LuShare2, LuTrash2 } from 'react-icons/lu';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState } from '@/components/empty-state';
import { FormAlert } from '@/components/form-alert';
import type { ShareView, WorkspaceSummary } from '@/lib/server/api';
import { grantShareAction, revokeShareAction, type SettingsState } from '../actions';

/** A table somebody could share, with the workspace that owns it. */
export interface ShareableCollection {
  id: number;
  key: string;
  name: string;
  workspaceKey: string;
}

/**
 * Cross-workspace sharing.
 *
 * The copy here works harder than most because the mechanism is genuinely easy to
 * misread. Three things it has to get across, all of them from §1.11:
 *
 *   A share is a **ceiling, not a grant**. Effective access is the AND of what the
 *   grantee already had and what the share allows — so ticking "delete" does not hand
 *   anybody delete, it declines to withhold it.
 *
 *   **Metadata follows the share; structure follows ownership.** The grantee can read
 *   the table and its fields, and cannot add a field, rename one or drop it.
 *
 *   **Relationships never cross.** A link field cannot point at a shared table, because
 *   a foreign key would outlive the grant and make "revoking a share revokes access"
 *   false.
 */
export function SharingPanel({
  shares,
  collections,
  workspaces,
  canAdminister,
}: {
  shares: ShareView[];
  collections: ShareableCollection[];
  workspaces: WorkspaceSummary[];
  canAdminister: boolean;
}) {
  const [state, formAction, pending] = useActionState<SettingsState, FormData>(
    grantShareAction,
    {},
  );
  const [collectionId, setCollectionId] = useState(collections[0]?.id.toString() ?? '');

  const chosen = collections.find((collection) => collection.id.toString() === collectionId);
  // A workspace cannot be granted access to its own table, and offering it would be a
  // no-op the API would have to explain away.
  const grantees = workspaces.filter((workspace) => workspace.key !== chosen?.workspaceKey);

  return (
    <Stack gap={4}>
      <Card.Root variant="subtle">
        <Card.Body>
          <Stack gap={2} fontSize="sm" color="fg.muted">
            <Text>
              Sharing lets one workspace read another&apos;s table. What it grants is a{' '}
              <strong>ceiling, not a permission</strong>: someone only ever gets what they
              already had and what the share allows, whichever is less.
            </Text>
            <Text>
              The owning workspace keeps the structure. A grantee can read the table and its
              fields but cannot add, rename or drop one — and no link field may point across a
              share, because a relationship would outlive the grant.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>

      {canAdminister && collections.length > 0 && workspaces.length > 1 ? (
        <Card.Root>
          <Card.Header>
            <Card.Title fontSize="md">Share a table</Card.Title>
            <Card.Description>
              Only an owner or administrator can grant one — a share crosses a boundary, so it
              needs authority over both sides.
            </Card.Description>
          </Card.Header>
          <Card.Body>
            {state.error ? <FormAlert>{state.error}</FormAlert> : null}
            {state.ok ? <FormAlert status="success">Share granted.</FormAlert> : null}

            <form action={formAction}>
              <Stack gap={4} mt={state.error || state.ok ? 3 : 0}>
                <Flex gap={3} align="center" wrap="wrap">
                  <NativeSelect.Root size="sm" width="18rem">
                    <NativeSelect.Field
                      name="collection_id"
                      value={collectionId}
                      onChange={(event) => setCollectionId(event.currentTarget.value)}
                    >
                      {collections.map((collection) => (
                        <option key={collection.id} value={collection.id}>
                          {collection.workspaceKey} · {collection.name}
                        </option>
                      ))}
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>

                  <LuArrowRight aria-hidden />

                  <NativeSelect.Root size="sm" width="14rem">
                    <NativeSelect.Field name="grantee_workspace_key">
                      {grantees.map((workspace) => (
                        <option key={workspace.key} value={workspace.key}>
                          {workspace.name}
                        </option>
                      ))}
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                </Flex>

                <Flex gap={5} wrap="wrap">
                  {/*
                    Read is not offered as a choice. A share that permits nothing is not
                    a share, and the API defaults it to true regardless — so a cleared
                    checkbox here would be a control that does not control anything.
                  */}
                  <Text fontSize="sm" color="fg.muted">
                    Read is always allowed. Additionally:
                  </Text>
                  <Checkbox name="can_create" size="sm">
                    Create rows
                  </Checkbox>
                  <Checkbox name="can_update" size="sm">
                    Update rows
                  </Checkbox>
                  <Checkbox name="can_delete" size="sm">
                    Delete rows
                  </Checkbox>
                </Flex>

                <Button type="submit" size="sm" alignSelf="flex-start" loading={pending}>
                  <LuShare2 /> Grant
                </Button>
              </Stack>
            </form>
          </Card.Body>
        </Card.Root>
      ) : null}

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Current shares</Card.Title>
        </Card.Header>
        <Card.Body>
          {shares.length === 0 ? (
            <EmptyState
              icon={<LuShare2 />}
              title="Nothing is shared"
              description="Every table is visible only inside the workspace that owns it."
            />
          ) : (
            <Table.Root size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Table</Table.ColumnHeader>
                  <Table.ColumnHeader>Shared with</Table.ColumnHeader>
                  <Table.ColumnHeader>Ceiling</Table.ColumnHeader>
                  <Table.ColumnHeader width="8rem" textAlign="end" />
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {shares.map((share) => (
                  <Table.Row key={share.id}>
                    <Table.Cell>
                      <Text fontSize="sm">{share.collectionKey}</Text>
                      <Text fontSize="xs" color="fg.muted">
                        owned by {share.ownerWorkspaceKey}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Text fontSize="sm">{share.granteeWorkspaceKey}</Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Flex gap={1} wrap="wrap">
                        {(
                          [
                            ['read', share.canRead],
                            ['create', share.canCreate],
                            ['update', share.canUpdate],
                            ['delete', share.canDelete],
                          ] as const
                        )
                          .filter(([, allowed]) => allowed)
                          .map(([label]) => (
                            <Badge key={label} size="sm" variant="subtle">
                              {label}
                            </Badge>
                          ))}
                      </Flex>
                    </Table.Cell>
                    <Table.Cell textAlign="end">
                      {canAdminister ? (
                        <form action={revokeShareAction}>
                          <input type="hidden" name="collection_id" value={share.collectionId} />
                          <input
                            type="hidden"
                            name="grantee_workspace_key"
                            value={share.granteeWorkspaceKey}
                          />
                          <Button type="submit" size="xs" variant="ghost" color="fg.error">
                            <LuTrash2 /> Revoke
                          </Button>
                        </form>
                      ) : null}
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
