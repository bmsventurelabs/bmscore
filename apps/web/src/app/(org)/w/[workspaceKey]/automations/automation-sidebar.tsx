'use client';

import { useActionState, useState } from 'react';
import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { Button, Field, Flex, Icon, Input, Stack, Text, Textarea } from '@chakra-ui/react';
import { LuPlus, LuWorkflow } from 'react-icons/lu';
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
import type { WorkflowSummaryView } from '@/lib/server/api';
import { createAutomationAction, type AutomationState } from './actions';
import { PublishBadge } from '@/components/publish-state';

/**
 * The workspace's automations, down the left.
 *
 * Deliberately the same component and the same width as Data's table list. The three
 * tools do different work, but "the list of things, and the one you have open" is one
 * idea, and a person moving between Data and Automations should not have to re-learn
 * where it lives or what a selected row looks like.
 */
export function AutomationSidebar({
  workflows,
  workspaceKey,
  canEdit,
}: {
  workflows: WorkflowSummaryView[];
  workspaceKey: string;
  canEdit: boolean;
}) {
  // From the path, not a prop: this renders in `automations/layout.tsx`, and a layout is
  // not given its children's params.
  const pathname = usePathname();
  const base = `/w/${encodeURIComponent(workspaceKey)}/automations`;

  return (
    <InspectorPanel.Root side="start" width="narrow">
      <InspectorPanel.Header>
        Automations
        {canEdit ? <CreateAutomationDialog workspaceKey={workspaceKey} /> : null}
      </InspectorPanel.Header>

      <InspectorPanel.Body>
        <Stack gap={0.5} p={2} as="nav" aria-label="Automations">
          {workflows.length === 0 ? (
            <Text fontSize="sm" color="fg.muted" p={2}>
              None yet.
            </Text>
          ) : (
            workflows.map((workflow) => {
              const href = `${base}/${encodeURIComponent(workflow.key)}`;
              const active = pathname === href || pathname.startsWith(`${href}/`);
              return (
                <NavigationItem
                  key={workflow.key}
                  variant="list"
                  asChild
                  data-selected={active ? '' : undefined}
                  aria-current={active ? 'page' : undefined}
                >
                  <NextLink href={href}>
                    <Icon asChild boxSize={4} flexShrink={0} color="fg.muted" mt={0.5}>
                      <LuWorkflow />
                    </Icon>
                    <Stack gap={1} minW={0} flex="1">
                      <Text as="span" truncate>
                        {workflow.name}
                      </Text>
                      {/*
                        The same chip the builder's header shows, so "what state is this
                        automation in" has one answer wherever it is asked.
                      */}
                      <Flex>
                        <PublishBadge
                          publishedVersion={workflow.currentVersion}
                          isEnabled={workflow.isEnabled}
                        />
                      </Flex>
                    </Stack>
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

function CreateAutomationDialog({ workspaceKey }: { workspaceKey: string }) {
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState<AutomationState, FormData>(
    createAutomationAction,
    {},
  );

  return (
    <DialogRoot open={open} onOpenChange={(event) => setOpen(event.open)}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="2xs" aria-label="New automation">
          <LuPlus />
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form action={formAction}>
          <DialogHeader>
            <DialogTitle>New automation</DialogTitle>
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
                  Its key is generated from this name once, and then never changes.
                </Field.HelperText>
              </Field.Root>
              <Field.Root>
                <Field.Label>Description</Field.Label>
                <Textarea name="description" rows={2} />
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
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </DialogRoot>
  );
}

/** Shown beside the list when the workspace has no automations at all. */
export function NoAutomationsYet({ canEdit }: { canEdit: boolean }) {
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
            <LuWorkflow />
          </Icon>
        </Flex>
        <Stack gap={1}>
          <Text fontWeight="semibold">No automations yet</Text>
          <Text fontSize="sm" color="fg.muted">
            {canEdit
              ? 'Create one with the + beside Automations to start with a trigger and build a chain of steps, or install a template from the organisation dashboard to get a working example.'
              : 'This workspace has no automations. An owner or admin can create one.'}
          </Text>
        </Stack>
      </Stack>
    </Flex>
  );
}
