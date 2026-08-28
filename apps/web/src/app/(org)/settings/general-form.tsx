'use client';

import { useActionState } from 'react';
import { Button, Field, Input, Stack } from '@chakra-ui/react';
import { FormAlert } from '@/components/form-alert';
import { renameOrganisationAction, type SettingsState } from './actions';

/**
 * Renaming the organisation.
 *
 * `defaultValue` rather than controlled state: this is one field with a Save button,
 * and a `useState` mirror of it would only exist to be kept in sync with a prop the
 * server already re-renders after every successful save.
 */
export function GeneralForm({ name, disabled }: { name: string; disabled: boolean }) {
  const [state, formAction, pending] = useActionState<SettingsState, FormData>(
    renameOrganisationAction,
    {},
  );

  return (
    <form action={formAction}>
      <Stack gap={4} maxW="lg">
        {state.error ? <FormAlert>{state.error}</FormAlert> : null}
        {state.ok ? <FormAlert status="success">Organisation renamed.</FormAlert> : null}

        <Field.Root required disabled={disabled}>
          <Field.Label>Organisation name</Field.Label>
          <Input name="name" defaultValue={name} maxLength={200} required />
          <Field.HelperText>
            Only the label changes. Every URL, database and stored record keeps pointing at the
            same organisation.
          </Field.HelperText>
        </Field.Root>

        <Button type="submit" alignSelf="flex-start" loading={pending} disabled={disabled}>
          Save
        </Button>
      </Stack>
    </form>
  );
}
