'use client';

import { useActionState, useState } from 'react';
import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { Button, Field, Flex, Icon, Input, Stack, Text, Textarea } from '@chakra-ui/react';
import { LuBot, LuPlus } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { InspectorPanel, ToolSidebar } from '@/components/editor';
import { PublishBadge } from '@/components/publish-state';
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
import type { AgentSummaryView } from '@/lib/server/api';
import { createAgentAction, type AgentState } from './actions';

/**
 * The workspace's agents, down the left.
 *
 * The third instance of one idea, and deliberately identical to Data's tables and
 * Automations' list: same component, same width, same selected state. Somebody moving
 * between the three tools should not have to re-learn where "the list of things" lives.
 */
export function AgentSidebar({
  agents,
  workspaceKey,
  canEdit,
}: {
  agents: AgentSummaryView[];
  workspaceKey: string;
  canEdit: boolean;
}) {
  const pathname = usePathname();
  const base = `/w/${encodeURIComponent(workspaceKey)}/ai`;

  return (
    <ToolSidebar title="Agents">
      <InspectorPanel.Header>
        Agents
        {canEdit ? <CreateAgentDialog workspaceKey={workspaceKey} /> : null}
      </InspectorPanel.Header>

      <InspectorPanel.Body>
        <Stack gap={0.5} p={2} as="nav" aria-label="Agents">
          {agents.length === 0 ? (
            <Text fontSize="sm" color="fg.muted" p={2}>
              None yet.
            </Text>
          ) : (
            agents.map((agent) => {
              const href = `${base}/${encodeURIComponent(agent.key)}`;
              const active = pathname === href || pathname.startsWith(`${href}/`);
              return (
                <NavigationItem
                  key={agent.key}
                  variant="list"
                  asChild
                  data-selected={active ? '' : undefined}
                  aria-current={active ? 'page' : undefined}
                >
                  <NextLink href={href}>
                    <Icon asChild boxSize={4} flexShrink={0} color="brand.ai" mt={0.5}>
                      <LuBot />
                    </Icon>
                    <Stack gap={1} minW={0} flex="1">
                      <Text as="span" truncate>
                        {agent.name}
                      </Text>
                      <Flex>
                        {/*
                          An archived agent is neither published nor draft — it is
                          switched off, which `isEnabled` is exactly the right shape for.
                        */}
                        <PublishBadge
                          publishedVersion={agent.publishedVersion}
                          latestVersion={agent.latestVersion}
                          isEnabled={agent.status !== 'archived'}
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
    </ToolSidebar>
  );
}

function CreateAgentDialog({ workspaceKey }: { workspaceKey: string }) {
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState<AgentState, FormData>(createAgentAction, {});

  return (
    <DialogRoot open={open} onOpenChange={(event) => setOpen(event.open)}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="2xs" aria-label="New agent">
          <LuPlus />
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form action={formAction}>
          <DialogHeader>
            <DialogTitle>New agent</DialogTitle>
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
                  It starts as a draft with no access to anything, and runs only once published.
                </Field.HelperText>
              </Field.Root>
              <Field.Root>
                <Field.Label>Description</Field.Label>
                <Textarea name="description" rows={2} maxLength={2000} />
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

/** Shown beside the list when the workspace has no agents at all. */
export function NoAgentsYet({ canEdit }: { canEdit: boolean }) {
  return (
    <Flex flex="1" minH={0} align="center" justify="center" p={8}>
      <Stack align="center" textAlign="center" gap={3} maxW="md">
        <Flex
          align="center"
          justify="center"
          boxSize={11}
          borderRadius="l3"
          bg="brand.aiSubtle"
          color="brand.ai"
        >
          <Icon asChild boxSize={5}>
            <LuBot />
          </Icon>
        </Flex>
        <Stack gap={1}>
          <Text fontWeight="semibold">No agents yet</Text>
          <Text fontSize="sm" color="fg.muted">
            {canEdit
              ? 'Create one with the + beside Agents to give it instructions, a model, and access to the tables it should be able to reach — or install a template from the organisation dashboard to get a working example.'
              : 'This workspace has no agents. An owner or admin can create one.'}
          </Text>
        </Stack>
      </Stack>
    </Flex>
  );
}
