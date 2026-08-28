'use client';

import { useActionState, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  Flex,
  Icon,
  Input,
  NativeSelect,
  Stack,
  Table,
  Text,
} from '@chakra-ui/react';
import { LuCrown, LuMail, LuRotateCw, LuTrash2, LuUserPlus, LuX } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { EmptyState } from '@/components/empty-state';
import type { InvitationView, MemberView } from '@/lib/server/api';
import {
  inviteMemberAction,
  removeMemberAction,
  resendInvitationAction,
  revokeInvitationAction,
  setMemberRoleAction,
  transferOwnershipAction,
  type SettingsState,
} from '../actions';

interface MembersPanelProps {
  members: MemberView[];
  invitations: InvitationView[];
  ownerCount: number;
  /** The caller's own role, which decides what is offered — never what is permitted. */
  role: 'owner' | 'admin' | 'member';
}

/**
 * Members, and the invitations that have not become members yet.
 *
 * One client component rather than four, because every control here mutates the same
 * two lists and splitting them would mean four `useActionState` hooks racing to own the
 * one alert line. The forms are plain `<form action={…}>` — no fetch, no client state
 * for the data itself, which the server re-renders after each action.
 *
 * What this component decides is what to **offer**. What is permitted is decided by the
 * API on every call: an admin cannot mint an admin, cannot act on an owner, and the
 * last owner cannot be removed or demoted — all re-checked server-side regardless of
 * what is rendered here. Hiding a button is a courtesy, not a control.
 */
export function MembersPanel({ members, invitations, ownerCount, role }: MembersPanelProps) {
  const isOwner = role === 'owner';
  const canAdminister = isOwner || role === 'admin';

  const [inviteState, inviteAction, inviting] = useActionState<SettingsState, FormData>(
    inviteMemberAction,
    {},
  );
  const [roleState, roleAction] = useActionState<SettingsState, FormData>(setMemberRoleAction, {});
  const [removeState, removeAction] = useActionState<SettingsState, FormData>(
    removeMemberAction,
    {},
  );
  const [transferState, transferAction] = useActionState<SettingsState, FormData>(
    transferOwnershipAction,
    {},
  );

  // The most recent refusal from any of the three row-level actions. They cannot fire
  // at once — each is a submit that re-renders the page — so one line is enough, and
  // three stacked alerts would leave stale ones on screen after a later success.
  const rowError = roleState.error ?? removeState.error ?? transferState.error;
  const rowMessage = transferState.message;

  const pending = invitations.filter((invitation) => invitation.status === 'pending');
  const spent = invitations.filter((invitation) => invitation.status !== 'pending');

  return (
    <Stack gap={4}>
      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Invite somebody</Card.Title>
          <Card.Description>
            They receive a link that only works for the address you type, and only until it
            expires or you withdraw it.
          </Card.Description>
        </Card.Header>
        <Card.Body>
          {inviteState.error ? <FormAlert>{inviteState.error}</FormAlert> : null}
          {inviteState.ok ? (
            <FormAlert status="success">{inviteState.message ?? 'Invitation created.'}</FormAlert>
          ) : null}

          <form action={inviteAction}>
            <Flex gap={3} mt={inviteState.error || inviteState.ok ? 3 : 0} wrap="wrap">
              <Input
                name="email"
                type="email"
                placeholder="colleague@example.com"
                flex="1"
                minW="16rem"
                required
                disabled={!canAdminister}
              />
              <NativeSelect.Root width="10rem" disabled={!canAdminister}>
                <NativeSelect.Field name="role" defaultValue="member">
                  <option value="member">Member</option>
                  {/*
                    Only an owner may invite an administrator, and the API refuses it
                    for anyone else. Leaving the option visible but disabled would be a
                    worse explanation than not offering it.
                  */}
                  {isOwner ? <option value="admin">Administrator</option> : null}
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
              <Button type="submit" loading={inviting} disabled={!canAdminister}>
                <LuUserPlus /> Invite
              </Button>
            </Flex>
          </form>

          {!canAdminister ? (
            <Text mt={3} fontSize="sm" color="fg.muted">
              Only an owner or administrator can invite people.
            </Text>
          ) : null}
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">
            Members{' '}
            <Badge size="sm" variant="subtle" ml={1}>
              {members.length}
            </Badge>
          </Card.Title>
          <Card.Description>
            {ownerCount === 1
              ? 'There is one owner. An organisation always needs at least one, so the last owner cannot be removed or stepped down.'
              : `There are ${ownerCount} owners.`}
          </Card.Description>
        </Card.Header>
        <Card.Body>
          {rowError ? <FormAlert>{rowError}</FormAlert> : null}
          {rowMessage ? <FormAlert status="success">{rowMessage}</FormAlert> : null}

          <Table.Root size="sm" mt={rowError || rowMessage ? 3 : 0}>
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeader>Person</Table.ColumnHeader>
                <Table.ColumnHeader width="12rem">Role</Table.ColumnHeader>
                <Table.ColumnHeader width="14rem" textAlign="end">
                  {canAdminister ? 'Actions' : ''}
                </Table.ColumnHeader>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {members.map((member) => (
                <MemberRow
                  key={member.user_id}
                  member={member}
                  isOwner={isOwner}
                  canAdminister={canAdminister}
                  roleAction={roleAction}
                  removeAction={removeAction}
                  transferAction={transferAction}
                />
              ))}
            </Table.Body>
          </Table.Root>
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Pending invitations</Card.Title>
          <Card.Description>
            Resending mints a new link and stops the old one working.
          </Card.Description>
        </Card.Header>
        <Card.Body>
          {pending.length === 0 ? (
            <EmptyState
              icon={<LuMail />}
              title="Nobody is waiting"
              description="Invitations you send appear here until they are accepted or withdrawn."
            />
          ) : (
            <Table.Root size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Address</Table.ColumnHeader>
                  <Table.ColumnHeader width="8rem">Role</Table.ColumnHeader>
                  <Table.ColumnHeader width="12rem">Expires</Table.ColumnHeader>
                  <Table.ColumnHeader width="12rem" textAlign="end" />
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {pending.map((invitation) => (
                  <Table.Row key={invitation.invitation_id}>
                    <Table.Cell>
                      <Text fontSize="sm">{invitation.email}</Text>
                      <Text fontSize="xs" color="fg.muted">
                        Invited by {invitation.invited_by_name ?? 'a colleague'}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge size="sm" variant="subtle">
                        {invitation.role}
                      </Badge>
                    </Table.Cell>
                    <Table.Cell>
                      <Text fontSize="xs" color="fg.muted">
                        {invitation.expires_at.slice(0, 10)}
                      </Text>
                    </Table.Cell>
                    <Table.Cell textAlign="end">
                      {canAdminister ? (
                        <Flex gap={2} justify="flex-end">
                          <form action={resendInvitationAction}>
                            <input
                              type="hidden"
                              name="invitation_id"
                              value={invitation.invitation_id}
                            />
                            <Button type="submit" size="xs" variant="outline">
                              <LuRotateCw /> Resend
                            </Button>
                          </form>
                          <form action={revokeInvitationAction}>
                            <input
                              type="hidden"
                              name="invitation_id"
                              value={invitation.invitation_id}
                            />
                            <Button type="submit" size="xs" variant="ghost" color="fg.error">
                              <LuX /> Withdraw
                            </Button>
                          </form>
                        </Flex>
                      ) : null}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          )}

          {spent.length > 0 ? (
            <Stack gap={1} mt={5}>
              <Text fontSize="xs" fontWeight="semibold" color="fg.muted" textTransform="uppercase">
                Earlier invitations
              </Text>
              {spent.map((invitation) => (
                <Flex key={invitation.invitation_id} gap={2} align="center" fontSize="sm">
                  <Text color="fg.muted">{invitation.email}</Text>
                  <Badge
                    size="sm"
                    variant="subtle"
                    colorPalette={invitation.status === 'accepted' ? 'green' : 'gray'}
                  >
                    {invitation.status}
                  </Badge>
                </Flex>
              ))}
            </Stack>
          ) : null}
        </Card.Body>
      </Card.Root>
    </Stack>
  );
}

/**
 * One member row.
 *
 * The role select submits its own form on change rather than needing a Save button —
 * there is exactly one field, and a per-row Save that is only ever clicked once is
 * furniture. `requestSubmit` rather than `submit` so React's action handling runs.
 */
function MemberRow({
  member,
  isOwner,
  canAdminister,
  roleAction,
  removeAction,
  transferAction,
}: {
  member: MemberView;
  isOwner: boolean;
  canAdminister: boolean;
  roleAction: (formData: FormData) => void;
  removeAction: (formData: FormData) => void;
  transferAction: (formData: FormData) => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [confirmingTransfer, setConfirmingTransfer] = useState(false);

  const label = member.display_name ?? member.email ?? member.user_id;
  // An owner's role is only editable by another owner, and never through this control:
  // stepping an owner down is a demotion the API guards, and stepping somebody *up* to
  // owner is a transfer, which has its own button and its own confirmation.
  const roleEditable = canAdminister && !member.is_self && (isOwner || member.role === 'member');

  return (
    <Table.Row>
      <Table.Cell>
        <Flex align="center" gap={2}>
          <Text fontSize="sm" fontWeight="medium">
            {label}
          </Text>
          {member.is_self ? (
            <Badge size="sm" variant="subtle">
              You
            </Badge>
          ) : null}
        </Flex>
        {member.display_name && member.email ? (
          <Text fontSize="xs" color="fg.muted">
            {member.email}
          </Text>
        ) : null}
      </Table.Cell>

      <Table.Cell>
        {member.role === 'owner' || !roleEditable ? (
          <Badge size="sm" variant="subtle" colorPalette={member.role === 'owner' ? 'purple' : 'gray'}>
            {member.role === 'owner' ? (
              <>
                <Icon as={LuCrown} boxSize={3} /> owner
              </>
            ) : (
              member.role
            )}
          </Badge>
        ) : (
          <form ref={form} action={roleAction}>
            <input type="hidden" name="user_id" value={member.user_id} />
            <NativeSelect.Root size="xs" width="9rem">
              <NativeSelect.Field
                name="role"
                defaultValue={member.role}
                onChange={() => form.current?.requestSubmit()}
              >
                <option value="member">Member</option>
                <option value="admin">Administrator</option>
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
          </form>
        )}
      </Table.Cell>

      <Table.Cell textAlign="end">
        {!canAdminister ? null : confirmingTransfer ? (
          <Flex gap={2} justify="flex-end" align="center">
            <Text fontSize="xs" color="fg.muted">
              Hand over the organisation?
            </Text>
            <form action={transferAction}>
              <input type="hidden" name="user_id" value={member.user_id} />
              <Button type="submit" size="xs" colorPalette="purple">
                Confirm
              </Button>
            </form>
            <Button size="xs" variant="ghost" onClick={() => setConfirmingTransfer(false)}>
              Cancel
            </Button>
          </Flex>
        ) : (
          <Flex gap={2} justify="flex-end">
            {isOwner && !member.is_self ? (
              <Button size="xs" variant="ghost" onClick={() => setConfirmingTransfer(true)}>
                <LuCrown /> Make owner
              </Button>
            ) : null}
            {member.is_self ? null : (
              <form action={removeAction}>
                <input type="hidden" name="user_id" value={member.user_id} />
                <Button type="submit" size="xs" variant="ghost" color="fg.error">
                  <LuTrash2 /> Remove
                </Button>
              </form>
            )}
          </Flex>
        )}
      </Table.Cell>
    </Table.Row>
  );
}
