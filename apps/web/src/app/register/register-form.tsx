'use client';

import { useActionState } from 'react';
import { Button, Field, Input, Stack } from '@chakra-ui/react';
import { FormAlert } from '@/components/form-alert';
import { registerAction, type RegisterState } from './actions';

export function RegisterForm({ next = '', email = '' }: { next?: string; email?: string }) {
  const [state, formAction, pending] = useActionState<RegisterState, FormData>(registerAction, {});

  return (
    <>
      {state.error ? <FormAlert>{state.error}</FormAlert> : null}

      <form action={formAction}>
        <input type="hidden" name="next" value={next} />
        <Stack gap={4}>
          <Field.Root>
            <Field.Label>Full name</Field.Label>
            <Input name="fullName" type="text" autoComplete="name" />
          </Field.Root>

          <Field.Root required>
            <Field.Label>Email</Field.Label>
            <Input
              name="email"
              type="email"
              autoComplete="email"
              defaultValue={state.email ?? email}
              required
            />
          </Field.Root>

          <Field.Root required>
            <Field.Label>Password</Field.Label>
            <Input
              name="password"
              type="password"
              autoComplete="new-password"
              minLength={12}
              required
            />
            <Field.HelperText>
              At least 12 characters, with upper case, lower case and a digit.
            </Field.HelperText>
          </Field.Root>

          <Button type="submit" w="full" loading={pending} loadingText="Creating account…">
            Create account
          </Button>
        </Stack>
      </form>
    </>
  );
}
