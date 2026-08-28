'use client';

import { useActionState, useState } from 'react';
import { Button, Field, Input, Stack, Textarea } from '@chakra-ui/react';
import { LuPlus } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import {
  DialogActionTrigger,
  DialogBody,
  DialogCloseTrigger,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { createWorkspaceAction, type CreateWorkspaceState } from './actions';

/**
 * The "Create" control in the top-right of All Workspaces.
 *
 * The action redirects into the new workspace on success, so there is no success state
 * to render here — only the failure one, which stays on screen because plan-limit
 * refusals are final and the user needs to read them.
 */
export function CreateWorkspaceDialog({ disabled }: { disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState<CreateWorkspaceState, FormData>(
    createWorkspaceAction,
    {},
  );

  return (
    <DialogRoot open={open} onOpenChange={(event) => setOpen(event.open)}>
      <DialogTrigger asChild>
        <Button size="sm" disabled={disabled}>
          <LuPlus /> Create
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form action={formAction}>
          <DialogHeader>
            <DialogTitle>New workspace</DialogTitle>
          </DialogHeader>
          {/*
            DialogCloseTrigger is the absolutely-positioned corner ✕ and renders its own
            CloseButton, so it takes no children. The footer's Cancel is an
            ActionTrigger — wrapping a Button in a CloseTrigger nests <button> inside
            <button>, which React reports as a hydration error.
          */}
          <DialogCloseTrigger />
          <DialogBody>
            <Stack gap={4}>
              {state.error ? <FormAlert>{state.error}</FormAlert> : null}
              <Field.Root required>
                <Field.Label>
                  Name <Field.RequiredIndicator />
                </Field.Label>
                <Input name="name" defaultValue={state.name} maxLength={120} autoFocus />
                <Field.HelperText>
                  You can rename it later. Its URL is generated from this name once and
                  then never changes.
                </Field.HelperText>
              </Field.Root>
              <Field.Root>
                <Field.Label>Description</Field.Label>
                <Textarea name="description" rows={3} maxLength={500} />
              </Field.Root>
            </Stack>
          </DialogBody>
          <DialogFooter>
            <DialogActionTrigger asChild>
              <Button variant="outline" type="button">
                Cancel
              </Button>
            </DialogActionTrigger>
            <Button type="submit" loading={pending}>
              Create workspace
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </DialogRoot>
  );
}
