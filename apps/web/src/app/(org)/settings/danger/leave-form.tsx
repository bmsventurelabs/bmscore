'use client';

import { useActionState, useState } from 'react';
import { Button, Field, Input, Stack, Text } from '@chakra-ui/react';
import { LuLogOut } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { leaveOrganisationAction, type SettingsState } from '../actions';

/**
 * Leaving the organisation.
 *
 * Type-the-name confirmation rather than a dialog, for the reason every irreversible
 * control in this app should have one: a modal is dismissed by reflex, and typing the
 * organisation's name requires having read which organisation this is. That matters
 * here specifically because the app switches between organisations from a menu, so
 * "which one am I in?" is a live question rather than a rhetorical one.
 *
 * The last owner is refused by the API rather than by this form. The button is offered
 * to them and the refusal explains itself, which is better than a disabled control that
 * cannot say why.
 */
export function LeaveOrganisationForm({ organisationName }: { organisationName: string }) {
  const [state, formAction, pending] = useActionState<SettingsState, FormData>(
    leaveOrganisationAction,
    {},
  );
  const [typed, setTyped] = useState('');

  return (
    <form action={formAction}>
      <Stack gap={4} maxW="lg">
        {state.error ? <FormAlert>{state.error}</FormAlert> : null}

        <Text fontSize="sm" color="fg.muted">
          You will lose access to everything in <strong>{organisationName}</strong> — its tables,
          automations and agents. Nothing is deleted; you are removed from it. Somebody still
          inside can invite you back.
        </Text>

        <Field.Root required>
          <Field.Label>
            Type <strong>{organisationName}</strong> to confirm
          </Field.Label>
          <Input
            name="confirm"
            value={typed}
            onChange={(event) => setTyped(event.currentTarget.value)}
            autoComplete="off"
            required
          />
        </Field.Root>

        <Button
          type="submit"
          colorPalette="red"
          alignSelf="flex-start"
          loading={pending}
          disabled={typed !== organisationName}
        >
          <LuLogOut /> Leave organisation
        </Button>
      </Stack>
    </form>
  );
}
