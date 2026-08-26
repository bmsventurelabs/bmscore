'use client';

import { useActionState } from 'react';
import { Button, Field, Input, Stack } from '@chakra-ui/react';
import { FormAlert } from '@/components/form-alert';
import { loginAction, type LoginState } from './actions';

export function LoginForm({ next }: { next: string }) {
  const [state, formAction, pending] = useActionState<LoginState, FormData>(loginAction, {});

  return (
    <>
      {state.error ? <FormAlert>{state.error}</FormAlert> : null}

      <form action={formAction}>
        <input type="hidden" name="next" value={next} />
        <Stack gap={4}>
          <Field.Root required>
            <Field.Label>Email</Field.Label>
            <Input
              name="email"
              type="email"
              autoComplete="email"
              defaultValue={state.email ?? ''}
              required
            />
          </Field.Root>

          <Field.Root required>
            <Field.Label>Password</Field.Label>
            <Input name="password" type="password" autoComplete="current-password" required />
          </Field.Root>

          <Button type="submit" w="full" loading={pending} loadingText="Signing in…">
            Sign in
          </Button>
        </Stack>
      </form>
    </>
  );
}
