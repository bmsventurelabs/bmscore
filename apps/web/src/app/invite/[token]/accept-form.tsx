'use client';

import { useActionState } from 'react';
import { Button, Stack } from '@chakra-ui/react';
import { FormAlert } from '@/components/form-alert';
import { acceptInviteAction, type AcceptInviteState } from './actions';

/**
 * The Accept button, and the one place a refusal is shown.
 *
 * The API's refusals are written to be read by the person holding the invitation —
 * "this invitation was sent to someone@example.com", "this invitation has expired" —
 * so they are surfaced verbatim rather than translated into a generic failure that
 * would leave somebody with no idea which of their addresses to sign in as.
 */
export function AcceptInviteForm({
  token,
  organisationName,
}: {
  token: string;
  organisationName: string;
}) {
  const [state, formAction, pending] = useActionState<AcceptInviteState, FormData>(
    acceptInviteAction,
    {},
  );

  return (
    <>
      {state.error ? <FormAlert>{state.error}</FormAlert> : null}

      <form action={formAction}>
        <input type="hidden" name="token" value={token} />
        <Stack gap={4}>
          <Button type="submit" w="full" loading={pending} loadingText="Joining…">
            Join {organisationName}
          </Button>
        </Stack>
      </form>
    </>
  );
}
