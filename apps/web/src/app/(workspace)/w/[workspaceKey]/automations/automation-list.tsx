'use client';

import { useActionState, useState } from 'react';
import NextLink from 'next/link';
import {
  Badge,
  Box,
  Button,
  Field,
  Flex,
  Input,
  Link as ChakraLink,
  Stack,
  Text,
  Textarea,
} from '@chakra-ui/react';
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
import type { WorkflowSummaryView } from '@/lib/server/api';
import { createAutomationAction, type AutomationState } from './actions';

/** The secondary left panel: Create at the top, the automations below it. */
export function AutomationList({
  workflows,
  activeKey,
  workspaceKey,
  canEdit,
}: {
  workflows: WorkflowSummaryView[];
  activeKey: string | null;
  workspaceKey: string;
  canEdit: boolean;
}) {
  const base = `/w/${encodeURIComponent(workspaceKey)}/automations`;

  return (
    <Flex
      direction="column"
      width={{ base: '13rem', xl: '16rem' }}
      flexShrink={0}
      borderRightWidth="1px"
      borderColor="border"
      minH={0}
      bg="bg.panel"
    >
      <Flex
        align="center"
        justify="space-between"
        gap={2}
        px={3}
        py={3}
        borderBottomWidth="1px"
        borderColor="border"
        flexShrink={0}
      >
        <Text fontSize="sm" fontWeight="semibold">
          Automations
        </Text>
        {canEdit ? <CreateAutomationDialog workspaceKey={workspaceKey} /> : null}
      </Flex>

      <Stack gap={0.5} p={2} overflowY="auto" flex="1">
        {workflows.length === 0 ? (
          <Text fontSize="sm" color="fg.muted" p={2}>
            None yet.
          </Text>
        ) : (
          workflows.map((workflow) => {
            const active = workflow.key === activeKey;
            return (
              <ChakraLink
                asChild
                key={workflow.key}
                px={2.5}
                py={2}
                borderRadius="l2"
                bg={active ? 'bg.emphasized' : 'transparent'}
                _hover={{ bg: active ? 'bg.emphasized' : 'bg.subtle', textDecoration: 'none' }}
              >
                <NextLink href={`${base}/${encodeURIComponent(workflow.key)}`}>
                  <Box minW={0} width="full">
                    <Text fontSize="sm" fontWeight={active ? 'semibold' : 'medium'} truncate>
                      {workflow.name}
                    </Text>
                    <Flex align="center" gap={1.5} pt={0.5}>
                      {workflow.currentVersion ? (
                        <Badge size="sm" colorPalette="green" variant="subtle">
                          v{workflow.currentVersion}
                        </Badge>
                      ) : (
                        <Badge size="sm" variant="subtle">
                          draft
                        </Badge>
                      )}
                    </Flex>
                  </Box>
                </NextLink>
              </ChakraLink>
            );
          })
        )}
      </Stack>
    </Flex>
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
        <Button size="xs" variant="outline">
          <LuPlus /> Create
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
