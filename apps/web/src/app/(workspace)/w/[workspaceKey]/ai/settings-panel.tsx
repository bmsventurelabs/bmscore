'use client';

import { useState, useTransition } from 'react';
import { Box, Button, Flex, Stack, Table, Tabs, Text } from '@chakra-ui/react';
import { LuPlug, LuSave } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { FormAlert } from '@/components/form-alert';
import { Checkbox } from '@/components/ui/checkbox';
import type {
  AgentPermissionView,
  AgentThreadView,
  CollectionView,
  PermissionGrantPayload,
} from '@/lib/server/api';
import { ChatPanel } from './chat-panel';
import { setPermissionsAction, type AgentState } from './actions';

const ACTIONS = ['read', 'create', 'update', 'delete'] as const;
type Action = (typeof ACTIONS)[number];

interface SettingsPanelProps {
  workspaceKey: string;
  agentKey: string;
  collections: CollectionView[];
  permissions: AgentPermissionView[];
  threads: AgentThreadView[];
  published: boolean;
  canEdit: boolean;
}

/** The panel beside the configuration form: Access, Chat, Channels. */
export function SettingsPanel(props: SettingsPanelProps) {
  return (
    <Tabs.Root defaultValue="access" height="full" display="flex" flexDirection="column">
      <Tabs.List flexShrink={0} px={3} pt={2}>
        <Tabs.Trigger value="access">Access</Tabs.Trigger>
        <Tabs.Trigger value="chat">Chat</Tabs.Trigger>
        <Tabs.Trigger value="channels">Channels</Tabs.Trigger>
      </Tabs.List>

      <Tabs.Content value="access" flex="1" minH={0} overflowY="auto" p={0}>
        <AccessTab {...props} />
      </Tabs.Content>

      <Tabs.Content value="chat" flex="1" minH={0} p={0}>
        <ChatPanel
          workspaceKey={props.workspaceKey}
          agentKey={props.agentKey}
          threads={props.threads}
          published={props.published}
        />
      </Tabs.Content>

      <Tabs.Content value="channels" flex="1" minH={0} overflowY="auto" p={4}>
        {/*
          There is no channel subsystem: no email, no Slack, no SMS, no webhook ingress
          anywhere in the platform. The tab exists because it is part of the intended
          shape of this screen, and it says what is actually true rather than listing
          providers that cannot be connected.
        */}
        <EmptyState
          icon={<LuPlug />}
          title="No channels available yet"
          description="Authenticated chat on this page is currently the only way to reach an agent. There is no email, messaging or webhook delivery to configure."
        />
      </Tabs.Content>
    </Tabs.Root>
  );
}

/**
 * The collection permission matrix.
 *
 * Deny by default: a table with nothing ticked is not merely un-granted, it is invisible
 * to the agent — `list_collections` never returns it, so the agent cannot discover that
 * it exists.
 *
 * The whole set is always sent. `PUT .../permissions` replaces rather than merges, so a
 * partial payload would revoke every grant it omitted.
 */
function AccessTab({
  workspaceKey,
  agentKey,
  collections,
  permissions,
  canEdit,
}: SettingsPanelProps) {
  const [grants, setGrants] = useState<Record<string, Record<Action, boolean>>>(() => {
    const initial: Record<string, Record<Action, boolean>> = {};
    for (const collection of collections) {
      const existing = permissions.find((p) => p.collectionKey === collection.key);
      initial[collection.key] = {
        read: existing?.canRead ?? false,
        create: existing?.canCreate ?? false,
        update: existing?.canUpdate ?? false,
        delete: existing?.canDelete ?? false,
      };
    }
    return initial;
  });
  const [state, setState] = useState<AgentState>({});
  const [dirty, setDirty] = useState(false);
  const [pending, startTransition] = useTransition();

  function toggle(collectionKey: string, action: Action, value: boolean) {
    setGrants((current) => {
      const row = { ...current[collectionKey]!, [action]: value };
      // Reading is the floor. The agent has no tool that writes without first finding
      // the record, so a create-without-read grant is a permission that cannot be used.
      if (action !== 'read' && value) row.read = true;
      if (action === 'read' && !value) {
        row.create = false;
        row.update = false;
        row.delete = false;
      }
      return { ...current, [collectionKey]: row };
    });
    setDirty(true);
    setState({});
  }

  function save() {
    const payload: PermissionGrantPayload[] = collections.map((collection) => ({
      collection: collection.key,
      ...grants[collection.key]!,
    }));

    startTransition(async () => {
      const result = await setPermissionsAction(workspaceKey, agentKey, payload);
      setState(result);
      if (result.ok) setDirty(false);
    });
  }

  if (collections.length === 0) {
    return (
      <Box p={4}>
        <Text fontSize="sm" color="fg.muted">
          This workspace has no tables yet, so there is nothing to grant.
        </Text>
      </Box>
    );
  }

  return (
    <Stack gap={3} p={3}>
      <Text fontSize="xs" color="fg.muted">
        What the agent may reach. Anything not ticked is invisible to it, not merely refused.
      </Text>

      {state.error ? <FormAlert>{state.error}</FormAlert> : null}
      {state.ok && !dirty ? <FormAlert status="success">Access saved.</FormAlert> : null}

      <Table.Root size="sm">
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeader>Table</Table.ColumnHeader>
            {ACTIONS.map((action) => (
              <Table.ColumnHeader key={action} textAlign="center" textTransform="capitalize">
                {action}
              </Table.ColumnHeader>
            ))}
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {collections.map((collection) => (
            <Table.Row key={collection.key}>
              <Table.Cell>
                <Text fontSize="sm" truncate>
                  {collection.name}
                </Text>
              </Table.Cell>
              {ACTIONS.map((action) => (
                <Table.Cell key={action} textAlign="center">
                  <Checkbox
                    aria-label={`${action} ${collection.name}`}
                    checked={grants[collection.key]?.[action] ?? false}
                    disabled={!canEdit}
                    onCheckedChange={(event) =>
                      toggle(collection.key, action, event.checked === true)
                    }
                  />
                </Table.Cell>
              ))}
            </Table.Row>
          ))}
        </Table.Body>
      </Table.Root>

      <Text fontSize="xs" color="fg.subtle">
        Grants are a ceiling. At run time each one is intersected with what this workspace can
        actually reach, so a table shared in read-only stays read-only.
      </Text>

      {canEdit ? (
        <Flex>
          <Button size="xs" onClick={save} loading={pending} disabled={!dirty}>
            <LuSave /> Save access
          </Button>
        </Flex>
      ) : null}
    </Stack>
  );
}
