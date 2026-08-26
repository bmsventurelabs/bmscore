'use client';

import { useActionState } from 'react';
import { Button, Field, Input, Stack, Text } from '@chakra-ui/react';
import { FormAlert } from '@/components/form-alert';
import { resetPasswordAction, type ResetPasswordState } from './actions';

export function ResetPasswordForm() {
  const [state, formAction, pending] = useActionState<ResetPasswordState, FormData>(
    resetPasswordAction,
    {},
  );

  return (
    <>
      {state.error ? <FormAlert>{state.error}</FormAlert> : null}

      {state.stage === 'confirm' ? (
        <>
          <Text fontSize="sm" color="fg.muted">
            Enter the code we sent to{' '}
            <Text as="strong" color="fg">
              {state.email}
            </Text>
            .
          </Text>

          <form action={formAction}>
            <input type="hidden" name="email" value={state.email ?? ''} />
            <input type="hidden" name="intent" value="confirm" />
            <Stack gap={4}>
              <Field.Root required>
                <Field.Label>Reset code</Field.Label>
                <Input name="code" inputMode="numeric" autoComplete="one-time-code" required />
              </Field.Root>

              <Field.Root required>
                <Field.Label>New password</Field.Label>
                <Input
                  name="password"
                  type="password"
                  autoComplete="new-password"
                  minLength={12}
                  required
                />
              </Field.Root>

              <Button type="submit" w="full" loading={pending} loadingText="Setting password…">
                Set new password
              </Button>
            </Stack>
          </form>
        </>
      ) : (
        <form action={formAction}>
          <input type="hidden" name="intent" value="request" />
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

            <Button type="submit" w="full" loading={pending} loadingText="Sending…">
              Send reset code
            </Button>
          </Stack>
        </form>
      )}
    </>
  );
}
