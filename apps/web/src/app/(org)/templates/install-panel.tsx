'use client';

import { useActionState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Badge,
  Button,
  Card,
  Flex,
  NativeSelect,
  SimpleGrid,
  Stack,
  Text,
} from '@chakra-ui/react';
import { LuCheck, LuDownload } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import type { TemplateView, WorkspaceSummary } from '@/lib/server/api';
import { installTemplateAction, type InstallTemplateState } from './actions';

interface InstallPanelProps {
  templates: TemplateView[];
  workspaces: WorkspaceSummary[];
  selectedWorkspaceKey: string;
  canInstall: boolean;
}

/**
 * The template catalogue plus its install target.
 *
 * The workspace picker is not a convenience: a template installs collections, an agent
 * and a workflow, and every one of those carries a `workspace_id`. The API has no
 * organisation-wide install and no organisation-wide install *state* either — the
 * status badges below are this workspace's, which is why changing the picker reloads.
 */
export function InstallPanel({
  templates,
  workspaces,
  selectedWorkspaceKey,
  canInstall,
}: InstallPanelProps) {
  const router = useRouter();
  const [state, formAction, pending] = useActionState<InstallTemplateState, FormData>(
    installTemplateAction,
    {},
  );

  return (
    <Stack gap={5}>
      <Flex align="center" gap={3} wrap="wrap">
        <Text fontSize="sm" fontWeight="medium">
          Install into
        </Text>
        <NativeSelect.Root size="sm" width="auto" minW="12rem">
          <NativeSelect.Field
            aria-label="Workspace to install into"
            value={selectedWorkspaceKey}
            onChange={(event) =>
              router.push(`/templates?workspace=${encodeURIComponent(event.target.value)}`)
            }
          >
            {workspaces.map((workspace) => (
              <option key={workspace.key} value={workspace.key}>
                {workspace.name}
              </option>
            ))}
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
      </Flex>

      {state.error ? <FormAlert>{state.error}</FormAlert> : null}
      {state.installed ? (
        <FormAlert status="info">
          Install started. It runs in the background — the tables, agent and workflow will
          appear in that workspace shortly.
        </FormAlert>
      ) : null}

      <SimpleGrid columns={{ base: 1, lg: 2 }} gap={4}>
        {templates.map((template) => {
          const installed = template.status === 'installed';
          const installing = template.status === 'installing';

          return (
            <Card.Root key={template.key}>
              <Card.Header>
                <Flex align="center" justify="space-between" gap={3}>
                  <Card.Title>{template.name}</Card.Title>
                  {installed ? (
                    <Badge colorPalette="green" size="sm">
                      <LuCheck /> Installed
                    </Badge>
                  ) : installing ? (
                    <Badge colorPalette="blue" size="sm">
                      Installing
                    </Badge>
                  ) : template.status === 'failed' ? (
                    <Badge colorPalette="red" size="sm">
                      Failed
                    </Badge>
                  ) : null}
                </Flex>
                <Card.Description>{template.description}</Card.Description>
              </Card.Header>

              <Card.Body>
                <Stack gap={2} fontSize="sm">
                  <Flex gap={2} wrap="wrap" align="baseline">
                    <Text color="fg.muted" minW="5.5rem">
                      Tables
                    </Text>
                    <Text>{template.collectionNames.join(', ')}</Text>
                  </Flex>
                  <Flex gap={2} wrap="wrap" align="baseline">
                    <Text color="fg.muted" minW="5.5rem">
                      Agent
                    </Text>
                    <Text>{template.agentName}</Text>
                  </Flex>
                  <Flex gap={2} wrap="wrap" align="baseline">
                    <Text color="fg.muted" minW="5.5rem">
                      Automation
                    </Text>
                    <Text>{template.workflowName}</Text>
                  </Flex>
                  {template.error ? (
                    <Text color="fg.error" fontSize="xs">
                      {template.error}
                    </Text>
                  ) : null}
                </Stack>
              </Card.Body>

              <Card.Footer>
                <form action={formAction}>
                  <input type="hidden" name="template_key" value={template.key} />
                  <input type="hidden" name="workspace_key" value={selectedWorkspaceKey} />
                  <Button
                    type="submit"
                    size="sm"
                    variant="outline"
                    loading={pending}
                    disabled={!canInstall || installed || installing}
                  >
                    <LuDownload />
                    {installed ? 'Already installed' : 'Install'}
                  </Button>
                </form>
              </Card.Footer>
            </Card.Root>
          );
        })}
      </SimpleGrid>

      {!canInstall ? (
        <Text fontSize="sm" color="fg.muted">
          Installing a template creates tables, an agent and an automation, so it needs an
          organisation owner or admin.
        </Text>
      ) : null}
    </Stack>
  );
}
