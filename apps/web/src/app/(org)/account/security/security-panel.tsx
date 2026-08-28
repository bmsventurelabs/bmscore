'use client';

import { useActionState, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  Code,
  Field,
  Flex,
  Input,
  Stack,
  Text,
} from '@chakra-ui/react';
import { LuKeyRound, LuLogOut, LuMail, LuShieldCheck, LuShieldOff } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import type { SecurityView } from '@/lib/server/api';
import {
  changePasswordAction,
  confirmEmailChangeAction,
  confirmMfaAction,
  disableMfaAction,
  signOutEverywhereAction,
  startEmailChangeAction,
  startMfaAction,
  type AccountState,
} from '../actions';

/**
 * Password, email, two-factor authentication and sessions.
 *
 * Each card owns its own `useActionState`, unlike the members panel where one alert
 * line was enough. Here they genuinely are independent — somebody can be halfway
 * through an email change while reading the MFA card — and a shared alert would show
 * "code sent" above a password form.
 *
 * Every operation reaches Cognito with **this person's own access token**. None of them
 * can act on another account, whatever is typed into them, which is why the whole
 * surface can be a set of plain forms with no confirmation dialogs except where the
 * consequence is losing access.
 */
export function SecurityPanel({ security }: { security: SecurityView }) {
  return (
    <Stack gap={4}>
      <PasswordCard />
      <EmailCard security={security} />
      <MfaCard enabled={security.mfa_enabled} />
      <SessionsCard />
    </Stack>
  );
}

function PasswordCard() {
  const [state, action, pending] = useActionState<AccountState, FormData>(
    changePasswordAction,
    {},
  );

  return (
    <Card.Root>
      <Card.Header>
        <Card.Title fontSize="md">Password</Card.Title>
        <Card.Description>
          Your current password is required — an open browser session is not enough to change
          it.
        </Card.Description>
      </Card.Header>
      <Card.Body>
        <form action={action}>
          <Stack gap={4} maxW="md">
            {state.error ? <FormAlert>{state.error}</FormAlert> : null}
            {state.ok ? <FormAlert status="success">{state.message}</FormAlert> : null}

            <Field.Root required>
              <Field.Label>Current password</Field.Label>
              <Input name="current_password" type="password" autoComplete="current-password" required />
            </Field.Root>
            <Field.Root required>
              <Field.Label>New password</Field.Label>
              <Input
                name="new_password"
                type="password"
                autoComplete="new-password"
                minLength={12}
                required
              />
              <Field.HelperText>
                At least 12 characters, with upper case, lower case and a digit.
              </Field.HelperText>
            </Field.Root>
            <Field.Root required>
              <Field.Label>Confirm new password</Field.Label>
              <Input name="confirm_password" type="password" autoComplete="new-password" required />
            </Field.Root>

            <Button type="submit" alignSelf="flex-start" loading={pending}>
              <LuKeyRound /> Change password
            </Button>
          </Stack>
        </form>
      </Card.Body>
    </Card.Root>
  );
}

function EmailCard({ security }: { security: SecurityView }) {
  const [startState, startAction, starting] = useActionState<AccountState, FormData>(
    startEmailChangeAction,
    {},
  );
  const [confirmState, confirmAction, confirming] = useActionState<AccountState, FormData>(
    confirmEmailChangeAction,
    {},
  );

  return (
    <Card.Root>
      <Card.Header>
        <Card.Title fontSize="md">Email address</Card.Title>
        <Card.Description>
          You sign in with this address, and invitations are matched against it.
        </Card.Description>
      </Card.Header>
      <Card.Body>
        <Stack gap={5} maxW="md">
          <Flex align="center" gap={2}>
            <Text fontSize="sm">{security.email ?? 'Unknown'}</Text>
            {/*
              An unverified address is the state an unfinished change leaves behind, and
              it is invisible unless said out loud: Cognito keeps signing the person in
              with the old address until the code is entered.
            */}
            <Badge size="sm" variant="subtle" colorPalette={security.email_verified ? 'green' : 'orange'}>
              {security.email_verified ? 'verified' : 'not verified'}
            </Badge>
          </Flex>

          <form action={startAction}>
            <Stack gap={3}>
              {startState.error ? <FormAlert>{startState.error}</FormAlert> : null}
              {startState.ok ? <FormAlert status="info">{startState.message}</FormAlert> : null}

              <Field.Root required>
                <Field.Label>New email address</Field.Label>
                <Input name="email" type="email" autoComplete="email" required />
              </Field.Root>
              <Button type="submit" size="sm" variant="outline" alignSelf="flex-start" loading={starting}>
                <LuMail /> Send a code
              </Button>
            </Stack>
          </form>

          <form action={confirmAction}>
            <Stack gap={3}>
              {confirmState.error ? <FormAlert>{confirmState.error}</FormAlert> : null}
              {confirmState.ok ? (
                <FormAlert status="success">{confirmState.message}</FormAlert>
              ) : null}

              <Field.Root>
                <Field.Label>Code from the new address</Field.Label>
                <Input name="code" inputMode="numeric" autoComplete="one-time-code" />
              </Field.Root>
              <Button type="submit" size="sm" alignSelf="flex-start" loading={confirming}>
                Confirm change
              </Button>
            </Stack>
          </form>
        </Stack>
      </Card.Body>
    </Card.Root>
  );
}

function MfaCard({ enabled }: { enabled: boolean }) {
  const [startState, startAction, starting] = useActionState<AccountState, FormData>(
    startMfaAction,
    {},
  );
  const [confirmState, confirmAction, confirming] = useActionState<AccountState, FormData>(
    confirmMfaAction,
    {},
  );
  const [disableState, disableAction, disabling] = useActionState<AccountState, FormData>(
    disableMfaAction,
    {},
  );

  return (
    <Card.Root>
      <Card.Header>
        <Flex justify="space-between" align="center" gap={3} wrap="wrap">
          <Stack gap={1}>
            <Card.Title fontSize="md">Two-factor authentication</Card.Title>
            <Card.Description>
              A six-digit code from an authenticator app, on top of your password.
            </Card.Description>
          </Stack>
          <Badge size="sm" variant="subtle" colorPalette={enabled ? 'green' : 'gray'}>
            {enabled ? 'on' : 'off'}
          </Badge>
        </Flex>
      </Card.Header>
      <Card.Body>
        <Stack gap={4} maxW="md">
          {startState.error ? <FormAlert>{startState.error}</FormAlert> : null}
          {confirmState.error ? <FormAlert>{confirmState.error}</FormAlert> : null}
          {disableState.error ? <FormAlert>{disableState.error}</FormAlert> : null}
          {confirmState.ok ? <FormAlert status="success">{confirmState.message}</FormAlert> : null}
          {disableState.ok ? <FormAlert status="success">{disableState.message}</FormAlert> : null}

          {enabled ? (
            <form action={disableAction}>
              <Button type="submit" size="sm" variant="outline" colorPalette="red" loading={disabling}>
                <LuShieldOff /> Turn off
              </Button>
            </form>
          ) : (
            <>
              {startState.mfa ? <TotpSecret secret={startState.mfa.secret} /> : null}

              <Flex gap={3} wrap="wrap">
                <form action={startAction}>
                  <Button type="submit" size="sm" variant="outline" loading={starting}>
                    <LuShieldCheck /> {startState.mfa ? 'Start over' : 'Set up'}
                  </Button>
                </form>
              </Flex>

              {startState.mfa ? (
                <form action={confirmAction}>
                  <Stack gap={3}>
                    <Field.Root required>
                      <Field.Label>Code from your authenticator</Field.Label>
                      <Input name="code" inputMode="numeric" autoComplete="one-time-code" required />
                    </Field.Root>
                    <Button type="submit" size="sm" alignSelf="flex-start" loading={confirming}>
                      Turn on
                    </Button>
                  </Stack>
                </form>
              ) : null}
            </>
          )}
        </Stack>
      </Card.Body>
    </Card.Root>
  );
}

/**
 * The secret, shown once.
 *
 * Typed in rather than scanned: rendering a QR code needs a generator library, and the
 * secret is short enough to enter by hand — every authenticator accepts it. Adding a
 * dependency to avoid twenty seconds of typing, for a screen most people see once, is
 * the wrong trade. Broken into groups of four because that is what makes a long
 * base32 string transcribable without losing your place.
 */
function TotpSecret({ secret }: { secret: string }) {
  const grouped = secret.match(/.{1,4}/g)?.join(' ') ?? secret;

  return (
    <Stack gap={2} p={4} borderWidth="1px" borderColor="border" rounded="l2" bg="bg.subtle">
      <Text fontSize="sm" fontWeight="medium">
        Add this key to your authenticator
      </Text>
      <Code fontSize="sm" p={2} wordBreak="break-all" whiteSpace="pre-wrap">
        {grouped}
      </Code>
      <Text fontSize="xs" color="fg.muted">
        Shown once. Enter the code your app produces below to finish — until you do, two-factor
        authentication stays off and your password alone still signs you in.
      </Text>
    </Stack>
  );
}

function SessionsCard() {
  const [confirming, setConfirming] = useState(false);

  return (
    <Card.Root>
      <Card.Header>
        <Card.Title fontSize="md">Sessions</Card.Title>
        <Card.Description>
          Signs out every browser and device, including this one.
        </Card.Description>
      </Card.Header>
      <Card.Body>
        <Stack gap={3} maxW="md">
          {/*
            Said plainly because it is a security claim that cannot be kept quietly:
            Cognito can revoke a refresh token but not an access token, so a stolen one
            keeps working until it expires. An hour is the pool's lifetime.
          */}
          <Text fontSize="sm" color="fg.muted">
            Refresh tokens are revoked immediately. An access token already issued keeps working
            until it expires, within the hour — there is no way to revoke one.
          </Text>

          {confirming ? (
            <Flex gap={2} align="center">
              <form action={signOutEverywhereAction}>
                <Button type="submit" size="sm" colorPalette="red">
                  Yes, sign out everywhere
                </Button>
              </form>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </Flex>
          ) : (
            <Button
              size="sm"
              variant="outline"
              colorPalette="red"
              alignSelf="flex-start"
              onClick={() => setConfirming(true)}
            >
              <LuLogOut /> Sign out everywhere
            </Button>
          )}
        </Stack>
      </Card.Body>
    </Card.Root>
  );
}
