'use client';

import { useActionState, useState } from 'react';
import NextLink from 'next/link';
import { Button, Field, Flex, Input, Link as ChakraLink, Stack } from '@chakra-ui/react';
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
import type { CollectionView } from '@/lib/server/api';
import { createCollectionAction, type MutationState } from './actions';

/**
 * The workspace's tables, as tabs across the top, with `+` immediately after the last.
 *
 * Tabs are links rather than client-side state so each table is its own URL, which is
 * what lets the filter and page state below them live in the query string.
 */
export function TableTabs({
  collections,
  activeKey,
  workspaceKey,
  canEditSchema,
}: {
  collections: CollectionView[];
  activeKey: string | null;
  workspaceKey: string;
  canEditSchema: boolean;
}) {
  const base = `/w/${encodeURIComponent(workspaceKey)}/data`;

  return (
    <Flex
      align="center"
      gap={1}
      borderBottomWidth="1px"
      borderColor="border"
      overflowX="auto"
      /*
        Explicitly hidden, not left to default. Once one axis is not `visible`, the
        other computes to `auto` rather than staying visible — so `overflowX: auto`
        alone was quietly giving the tab strip a vertical scrollbar of its own.
      */
      overflowY="hidden"
      pb={0}
    >
      {collections.map((collection) => {
        const active = collection.key === activeKey;
        return (
          <ChakraLink
            asChild
            key={collection.key}
            px={3}
            py={2}
            fontSize="sm"
            whiteSpace="nowrap"
            fontWeight={active ? 'semibold' : 'medium'}
            color={active ? 'fg' : 'fg.muted'}
            borderBottomWidth="2px"
            borderColor={active ? 'fg' : 'transparent'}
            mb="-1px"
            _hover={{ color: 'fg', textDecoration: 'none' }}
          >
            <NextLink href={`${base}/${encodeURIComponent(collection.key)}`}>
              {collection.name}
            </NextLink>
          </ChakraLink>
        );
      })}

      {canEditSchema ? <CreateTableDialog workspaceKey={workspaceKey} /> : null}
    </Flex>
  );
}

function CreateTableDialog({ workspaceKey }: { workspaceKey: string }) {
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState<MutationState, FormData>(
    createCollectionAction,
    {},
  );

  return (
    <DialogRoot open={open} onOpenChange={(event) => setOpen(event.open)}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs" aria-label="New table" ml={1}>
          <LuPlus />
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form action={formAction}>
          <DialogHeader>
            <DialogTitle>New table</DialogTitle>
          </DialogHeader>
          <DialogCloseTrigger />
          <DialogBody>
            <Stack gap={4}>
              {state.error ? <FormAlert>{state.error}</FormAlert> : null}
              <input type="hidden" name="workspace_key" value={workspaceKey} />
              <Field.Root required>
                <Field.Label>
                  Name <Field.RequiredIndicator />
                </Field.Label>
                <Input name="name" maxLength={200} autoFocus />
                <Field.HelperText>
                  The table starts empty — add its fields from the header once it exists.
                </Field.HelperText>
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
              Create table
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </DialogRoot>
  );
}
