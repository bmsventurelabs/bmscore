'use client';

import { useActionState } from 'react';
import { Avatar, Button, Field, Flex, Input, Stack, Text } from '@chakra-ui/react';
import { FormAlert } from '@/components/form-alert';
import { initialsFor } from '@/lib/people';
import { updateProfileAction, type AccountState } from './actions';

/**
 * Display name, and the avatar that is derived from it.
 *
 * **Uploaded avatars are deliberately not here.** Every bucket this platform has is a
 * tenant's, scoped to one organisation — and a person belongs to several. Putting a
 * face in one organisation's bucket would make it visible to that organisation's role
 * and invisible everywhere else, and giving people a *shared* bucket means new
 * infrastructure plus a decision about whether an avatar is public. Neither is a
 * settings-page decision, so the initials stand until it is made deliberately.
 */
export function ProfileForm({
  displayName,
  email,
}: {
  displayName: string | null;
  email: string | null;
}) {
  const [state, formAction, pending] = useActionState<AccountState, FormData>(
    updateProfileAction,
    {},
  );

  return (
    <form action={formAction}>
      <Stack gap={5} maxW="lg">
        {state.error ? <FormAlert>{state.error}</FormAlert> : null}
        {state.ok ? <FormAlert status="success">Profile saved.</FormAlert> : null}

        <Flex align="center" gap={4}>
          <Avatar.Root size="lg">
            <Avatar.Fallback>{initialsFor(displayName ?? email ?? '?')}</Avatar.Fallback>
          </Avatar.Root>
          <Stack gap={0.5}>
            <Text fontSize="sm" fontWeight="medium">
              Your initials
            </Text>
            <Text fontSize="xs" color="fg.muted">
              Taken from your name. Picture uploads are not available yet.
            </Text>
          </Stack>
        </Flex>

        <Field.Root required>
          <Field.Label>Display name</Field.Label>
          <Input
            name="display_name"
            defaultValue={displayName ?? ''}
            maxLength={120}
            autoComplete="name"
            required
          />
          <Field.HelperText>
            What colleagues see beside your records, approvals and comments.
          </Field.HelperText>
        </Field.Root>

        <Field.Root disabled>
          <Field.Label>Email</Field.Label>
          <Input value={email ?? ''} readOnly />
          <Field.HelperText>
            Changing your email is on the Security tab — it needs a code sent to the new address.
          </Field.HelperText>
        </Field.Root>

        <Button type="submit" alignSelf="flex-start" loading={pending}>
          Save
        </Button>
      </Stack>
    </form>
  );
}
