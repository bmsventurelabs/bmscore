'use client';

import { useActionState, useState } from 'react';
import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { Button, Field, Flex, Icon, Input, Stack, Text } from '@chakra-ui/react';
import { LuPlus, LuTable2 } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { InspectorPanel } from '@/components/editor';
import { NavigationItem } from '@/components/ui/navigation-item';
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
 * The workspace's tables, down the left.
 *
 * This was a horizontal tab strip, and the strip was the thing that stopped Data reading
 * as a data workspace. Tabs say "a few peers, all visible"; the seeded fixture has eight
 * tables and a real tenant will have thirty, at which point a strip is a horizontal
 * scrollbar hiding most of the workspace behind an affordance nobody sees. A vertical
 * list holds thirty names without scrolling and has somewhere obvious to grow.
 *
 * Still links, one URL per table, for the reason `settings-tabs.tsx` sets out: the filter
 * and page state below live in that URL's query string, so a table has to *be* a URL.
 */
export function TableSidebar({
  collections,
  workspaceKey,
  canEditSchema,
}: {
  collections: CollectionView[];
  workspaceKey: string;
  canEditSchema: boolean;
}) {
  // From the path, not a prop: this is rendered by `data/layout.tsx`, and a layout is not
  // given its children's params.
  const pathname = usePathname();
  const base = `/w/${encodeURIComponent(workspaceKey)}/data`;

  return (
    <InspectorPanel.Root side="start" width="narrow">
      <InspectorPanel.Header>
        Tables
        {canEditSchema ? <CreateTableDialog workspaceKey={workspaceKey} /> : null}
      </InspectorPanel.Header>

      <InspectorPanel.Body>
        <Stack gap={0.5} p={2} as="nav" aria-label="Tables">
          {collections.length === 0 ? (
            <Text fontSize="sm" color="fg.muted" p={2}>
              None yet.
            </Text>
          ) : (
            collections.map((collection) => {
              const href = `${base}/${encodeURIComponent(collection.key)}`;
              const active = pathname === href || pathname.startsWith(`${href}/`);
              return (
                <NavigationItem
                  key={collection.key}
                  variant="list"
                  asChild
                  data-selected={active ? '' : undefined}
                  aria-current={active ? 'page' : undefined}
                >
                  <NextLink href={href}>
                    <Icon asChild boxSize={4} flexShrink={0} color="fg.muted">
                      <LuTable2 />
                    </Icon>
                    <Text as="span" truncate>
                      {collection.name}
                    </Text>
                  </NextLink>
                </NavigationItem>
              );
            })
          )}
        </Stack>
      </InspectorPanel.Body>
    </InspectorPanel.Root>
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
        <Button variant="ghost" size="2xs" aria-label="New table">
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

/** Shown beside the list when the workspace has no tables at all. */
export function NoTablesYet({ canEditSchema }: { canEditSchema: boolean }) {
  return (
    <Flex flex="1" minH={0} align="center" justify="center" p={8}>
      <Stack align="center" textAlign="center" gap={3} maxW="md">
        <Flex
          align="center"
          justify="center"
          boxSize={11}
          borderRadius="l3"
          bg="bg.subtle"
          color="fg.muted"
        >
          <Icon asChild boxSize={5}>
            <LuTable2 />
          </Icon>
        </Flex>
        <Stack gap={1}>
          <Text fontWeight="semibold">No tables yet</Text>
          <Text fontSize="sm" color="fg.muted">
            {canEditSchema
              ? 'Create one with the + beside Tables, or install a template from the organisation dashboard to get a working set.'
              : 'This workspace has no tables. An owner or admin can create one, or install a template.'}
          </Text>
        </Stack>
      </Stack>
    </Flex>
  );
}
