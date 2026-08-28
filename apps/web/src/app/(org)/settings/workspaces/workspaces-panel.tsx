'use client';

import { useActionState, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  Flex,
  Input,
  NativeSelect,
  Stack,
  Table,
  Text,
  Textarea,
} from '@chakra-ui/react';
import { LuPencil, LuTrash2, LuUserPlus } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import type { DirectoryUserView, WorkspaceMemberView, WorkspaceSummary } from '@/lib/server/api';
import {
  putWorkspaceMemberAction,
  removeWorkspaceMemberAction,
  renameWorkspaceSettingAction,
  type SettingsState,
} from '../actions';

export interface WorkspaceDetailRow {
  workspace: WorkspaceSummary;
  members: WorkspaceMemberView[];
}

/**
 * Workspace names, descriptions and membership — the rename and member routes that
 * have been tested and callable since workspaces shipped, with nothing to click.
 *
 * The membership table is worth reading carefully, because the thing it controls is
 * subtle: a workspace is an **authorisation boundary, not an isolation boundary**.
 * Removing somebody here stops them entering that department; it does not isolate them
 * the way an organisation does, and the copy says so rather than implying a guarantee
 * that PostgreSQL is not making.
 */
export function WorkspacesPanel({
  rows,
  directory,
  canAdminister,
}: {
  rows: WorkspaceDetailRow[];
  directory: DirectoryUserView[];
  canAdminister: boolean;
}) {
  const [renameState, renameAction] = useActionState<SettingsState, FormData>(
    renameWorkspaceSettingAction,
    {},
  );
  const [memberState, memberAction] = useActionState<SettingsState, FormData>(
    putWorkspaceMemberAction,
    {},
  );

  const error = renameState.error ?? memberState.error;

  return (
    <Stack gap={4}>
      {error ? <FormAlert>{error}</FormAlert> : null}

      {rows.map(({ workspace, members }) => (
        <WorkspaceCard
          key={workspace.key}
          workspace={workspace}
          members={members}
          directory={directory}
          canAdminister={canAdminister}
          renameAction={renameAction}
          memberAction={memberAction}
        />
      ))}
    </Stack>
  );
}

function WorkspaceCard({
  workspace,
  members,
  directory,
  canAdminister,
  renameAction,
  memberAction,
}: {
  workspace: WorkspaceSummary;
  members: WorkspaceMemberView[];
  directory: DirectoryUserView[];
  canAdminister: boolean;
  renameAction: (formData: FormData) => void;
  memberAction: (formData: FormData) => void;
}) {
  const [editing, setEditing] = useState(false);

  const byId = new Map(directory.map((person) => [person.user_id, person]));
  const memberIds = new Set(members.map((member) => member.userId));
  // Only people who are in the organisation but not yet in this workspace. Offering
  // somebody already listed would produce a silent no-op upsert.
  const addable = directory.filter((person) => !memberIds.has(person.user_id));

  return (
    <Card.Root>
      <Card.Header>
        <Flex justify="space-between" align="flex-start" gap={3} wrap="wrap">
          <Stack gap={1} minW={0}>
            <Flex align="center" gap={2}>
              <Card.Title fontSize="md">{workspace.name}</Card.Title>
              {workspace.is_default ? (
                <Badge size="sm" variant="subtle">
                  Default
                </Badge>
              ) : null}
            </Flex>
            <Text fontSize="xs" color="fg.muted" fontFamily="mono">
              {workspace.key}
            </Text>
          </Stack>
          {canAdminister ? (
            <Button size="xs" variant="outline" onClick={() => setEditing((open) => !open)}>
              <LuPencil /> {editing ? 'Cancel' : 'Rename'}
            </Button>
          ) : null}
        </Flex>
      </Card.Header>

      <Card.Body>
        <Stack gap={5}>
          {editing ? (
            <form action={renameAction}>
              <input type="hidden" name="workspace_key" value={workspace.key} />
              <Stack gap={3} maxW="lg">
                <Input name="name" defaultValue={workspace.name} maxLength={120} required />
                <Textarea
                  name="description"
                  defaultValue={workspace.description ?? ''}
                  placeholder="What this workspace is for"
                  rows={2}
                  maxLength={500}
                />
                <Text fontSize="xs" color="fg.muted">
                  The key <strong>{workspace.key}</strong> does not change. It is what every URL
                  and audit row already points at.
                </Text>
                <Button type="submit" size="sm" alignSelf="flex-start">
                  Save
                </Button>
              </Stack>
            </form>
          ) : (
            <Text fontSize="sm" color="fg.muted">
              {workspace.description ?? 'No description.'}
            </Text>
          )}

          <Stack gap={2}>
            <Text fontSize="xs" fontWeight="semibold" color="fg.muted" textTransform="uppercase">
              Members
            </Text>

            {members.length === 0 ? (
              <Text fontSize="sm" color="fg.muted">
                Nobody has been added. Owners and administrators of the organisation can still
                enter every workspace.
              </Text>
            ) : (
              <Table.Root size="sm">
                <Table.Body>
                  {members.map((member) => {
                    const person = byId.get(member.userId);
                    return (
                      <Table.Row key={member.userId}>
                        <Table.Cell>
                          <Text fontSize="sm">
                            {person?.display_name ?? person?.email ?? member.userId}
                          </Text>
                        </Table.Cell>
                        <Table.Cell width="8rem">
                          <Badge size="sm" variant="subtle">
                            {member.role}
                          </Badge>
                        </Table.Cell>
                        <Table.Cell width="8rem" textAlign="end">
                          {canAdminister ? (
                            <form action={removeWorkspaceMemberAction}>
                              <input type="hidden" name="workspace_key" value={workspace.key} />
                              <input type="hidden" name="user_id" value={member.userId} />
                              <Button type="submit" size="xs" variant="ghost" color="fg.error">
                                <LuTrash2 /> Remove
                              </Button>
                            </form>
                          ) : null}
                        </Table.Cell>
                      </Table.Row>
                    );
                  })}
                </Table.Body>
              </Table.Root>
            )}

            {canAdminister && addable.length > 0 ? (
              <form action={memberAction}>
                <input type="hidden" name="workspace_key" value={workspace.key} />
                <Flex gap={2} mt={1} wrap="wrap">
                  <NativeSelect.Root size="sm" width="16rem">
                    <NativeSelect.Field name="user_id">
                      {addable.map((person) => (
                        <option key={person.user_id} value={person.user_id}>
                          {person.display_name ?? person.email ?? person.user_id}
                        </option>
                      ))}
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                  <NativeSelect.Root size="sm" width="9rem">
                    <NativeSelect.Field name="role" defaultValue="member">
                      <option value="member">Member</option>
                      <option value="admin">Administrator</option>
                      <option value="owner">Owner</option>
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                  <Button type="submit" size="sm" variant="outline">
                    <LuUserPlus /> Add
                  </Button>
                </Flex>
              </form>
            ) : null}
          </Stack>
        </Stack>
      </Card.Body>
    </Card.Root>
  );
}
