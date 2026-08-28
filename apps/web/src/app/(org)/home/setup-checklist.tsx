'use client';

import { useActionState } from 'react';
import NextLink from 'next/link';
import {
  Box,
  Button,
  Card,
  Flex,
  Icon,
  Input,
  NativeSelect,
  Progress,
  Stack,
  Text,
} from '@chakra-ui/react';
import { LuArrowRight, LuCheck, LuUserPlus } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { inviteFromHomeAction, type HomeInviteState } from './actions';

export interface SetupStep {
  id: string;
  title: string;
  description: string;
  done: boolean;
  /** Where to go to do it, for the steps that are a navigation. */
  href?: string;
  action?: string;
  /** The invite step is a form rather than a link, so it can be done from here. */
  kind?: 'invite';
}

/**
 * The setup checklist.
 *
 * Three properties are deliberate:
 *
 *   **Every step is derived from real state, never stored.** "Have you invited anyone?"
 *   is answered by counting members and pending invitations, not by a `setup_progress`
 *   row somebody has to remember to write. Nothing can drift, there is no migration,
 *   and a step un-ticks itself if the thing it describes is undone.
 *
 *   **It disappears when it is finished.** Onboarding that stays on the dashboard
 *   forever becomes furniture people stop seeing. The parent renders this only while
 *   something is outstanding.
 *
 *   **The invite step works here.** It is the one action that does not need the tenant
 *   database — invitations are control-plane rows — which is exactly why it is the step
 *   offered during provisioning, when nothing else can be done yet.
 */
export function SetupChecklist({
  steps,
  canInvite,
  heading = 'Get set up',
  description,
}: {
  steps: SetupStep[];
  canInvite: boolean;
  heading?: string;
  description?: string;
}) {
  const [inviteState, invite, inviting] = useActionState<HomeInviteState, FormData>(
    inviteFromHomeAction,
    {},
  );

  const done = steps.filter((step) => step.done).length;

  return (
    <Card.Root>
      <Card.Header>
        <Card.Title fontSize="md">{heading}</Card.Title>
        {description ? <Card.Description>{description}</Card.Description> : null}
      </Card.Header>
      <Card.Body>
        <Stack gap={5}>
          <Stack gap={2}>
            <Flex justify="space-between" align="baseline">
              <Text fontSize="xs" color="fg.muted">
                {done} of {steps.length} done
              </Text>
            </Flex>
            <Progress.Root value={(done / steps.length) * 100} size="sm">
              <Progress.Track>
                <Progress.Range />
              </Progress.Track>
            </Progress.Root>
          </Stack>

          <Stack gap={0} separator={<Box borderTopWidth="1px" borderColor="border" />}>
            {steps.map((step) => (
              <Flex key={step.id} gap={3} align="flex-start" py={3}>
                <Box
                  display="flex"
                  alignItems="center"
                  justifyContent="center"
                  boxSize={5}
                  mt={0.5}
                  flexShrink={0}
                  borderRadius="full"
                  borderWidth={step.done ? '0' : '1px'}
                  borderColor="border.emphasized"
                  bg={step.done ? 'bg.inverted' : 'transparent'}
                  color={step.done ? 'fg.inverted' : 'fg.muted'}
                >
                  {step.done ? <Icon as={LuCheck} boxSize={3} /> : null}
                </Box>

                <Stack gap={1} flex="1" minW={0}>
                  <Text
                    fontSize="sm"
                    fontWeight="medium"
                    color={step.done ? 'fg.muted' : 'fg'}
                    textDecoration={step.done ? 'line-through' : undefined}
                  >
                    {step.title}
                  </Text>
                  {step.done ? null : (
                    <Text fontSize="xs" color="fg.muted">
                      {step.description}
                    </Text>
                  )}

                  {/*
                    Done in place, not linked to. Invitations are control-plane rows, so
                    this is the one step that works while the tenant database is still
                    being built — which is what makes the provisioning wait useful rather
                    than a spinner.
                  */}
                  {!step.done && step.kind === 'invite' && canInvite ? (
                    <form action={invite}>
                      <Stack gap={2} mt={1}>
                        {inviteState.error ? <FormAlert>{inviteState.error}</FormAlert> : null}
                        {inviteState.ok ? (
                          <FormAlert status="success">{inviteState.message}</FormAlert>
                        ) : null}
                        <Flex gap={2} wrap="wrap">
                          <Input
                            name="email"
                            type="email"
                            size="sm"
                            placeholder="colleague@example.com"
                            flex="1"
                            minW="14rem"
                            required
                          />
                          <NativeSelect.Root size="sm" width="8rem">
                            <NativeSelect.Field name="role" defaultValue="member">
                              <option value="member">Member</option>
                              <option value="admin">Administrator</option>
                            </NativeSelect.Field>
                            <NativeSelect.Indicator />
                          </NativeSelect.Root>
                          <Button type="submit" size="sm" loading={inviting}>
                            <LuUserPlus /> Invite
                          </Button>
                        </Flex>
                      </Stack>
                    </form>
                  ) : null}
                </Stack>

                {!step.done && step.href ? (
                  <Button asChild size="xs" variant="outline" flexShrink={0}>
                    <NextLink href={step.href}>
                      {step.action ?? 'Open'} <LuArrowRight />
                    </NextLink>
                  </Button>
                ) : null}
              </Flex>
            ))}
          </Stack>
        </Stack>
      </Card.Body>
    </Card.Root>
  );
}
