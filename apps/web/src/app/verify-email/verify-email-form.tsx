'use client';

import { useActionState } from 'react';
import { Button, Field, Input, Stack, Text } from '@chakra-ui/react';
import { FormAlert } from '@/components/form-alert';
import { verifyEmailAction, type VerifyEmailState } from './actions';

export function VerifyEmailForm({
  email: initialEmail,
  next = '',
}: {
  email: string;
  next?: string;
}) {
  const [state, formAction, pending] = useActionState<VerifyEmailState, FormData>(
    verifyEmailAction,
    {},
  );

  // Prefer the address the action echoed back, so it survives a failed attempt.
  const email = state.email ?? initialEmail;

  return (
    <>
      <Text fontSize="sm" color="fg.muted">
        We sent a confirmation code to{' '}
        <Text as="strong" color="fg">
          {email}
        </Text>
        .
      </Text>

      {state.error ? <FormAlert>{state.error}</FormAlert> : null}
      {state.sent ? <FormAlert status="success">A new code is on its way.</FormAlert> : null}

      <form action={formAction}>
        <input type="hidden" name="email" value={email} />
        <input type="hidden" name="next" value={next} />
        <input type="hidden" name="intent" value="confirm" />
        <Stack gap={4}>
          <Field.Root required>
            <Field.Label>Confirmation code</Field.Label>
            <Input name="code" inputMode="numeric" autoComplete="one-time-code" required />
          </Field.Root>

          <Button type="submit" w="full" loading={pending} loadingText="Confirming…">
            Confirm
          </Button>
        </Stack>
      </form>

      <form action={formAction}>
        <input type="hidden" name="email" value={email} />
        <input type="hidden" name="intent" value="resend" />
        <Button type="submit" variant="ghost" size="sm" w="full" disabled={pending}>
          Send a new code
        </Button>
      </form>
    </>
  );
}
