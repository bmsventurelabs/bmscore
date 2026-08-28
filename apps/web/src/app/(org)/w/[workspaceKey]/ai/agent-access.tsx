'use client';

import { useMemo, useState, useTransition } from 'react';
import { Box, Flex, Stack, Table, Text } from '@chakra-ui/react';
import { LuSave } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { Checkbox } from '@/components/ui/checkbox';
import { ToolbarButton } from '@/components/ui/toolbar-button';
import {
  ACCESS_ACTIONS,
  ACTION_LABELS,
  grantsAnything,
  summariseAccess,
  toggleGrant,
  type AccessGrants,
} from '@/lib/agent-access';
import type { AgentPermissionView, CollectionView, PermissionGrantPayload } from '@/lib/server/api';
import { setPermissionsAction, type AgentState } from './actions';

/**
 * The collection permission matrix — what the agent may reach.
 *
 * Deny by default: a table with nothing ticked is not merely un-granted, it is invisible
 * to the agent. `list_collections` never returns it, so the agent cannot discover that it
 * exists. That is worth saying on the screen, because "unticked" reads as "refused" and
 * the difference matters when you are reasoning about what an agent could possibly do.
 *
 * The whole set is always sent. `PUT .../permissions` replaces rather than merges, so a
 * partial payload would revoke every grant it omitted.
 *
 * The column headings are View / Add / Edit / Delete. The payload is still
 * read / create / update / delete — `lib/agent-access.ts` holds that mapping and explains
 * why it is one-way.
 */
export function AgentAccess({
  workspaceKey,
  agentKey,
  collections,
  permissions,
  canEdit,
}: {
  workspaceKey: string;
  agentKey: string;
  collections: CollectionView[];
  permissions: AgentPermissionView[];
  canEdit: boolean;
}) {
  const [grants, setGrants] = useState<AccessGrants>(() => {
    const initial: AccessGrants = {};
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

  const summary = useMemo(() => summariseAccess(grants, collections), [grants, collections]);

  function toggle(collectionKey: string, action: (typeof ACCESS_ACTIONS)[number], value: boolean) {
    setGrants((current) => ({
      ...current,
      [collectionKey]: toggleGrant(current[collectionKey]!, action, value),
    }));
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
    <Stack gap={4} p={4}>
      {/*
        The grid as sentences. Thirty-two checkboxes are precise and unreadable; this is
        the same information in the form somebody can check against what they meant, and
        it is grouped by verb because the question people actually have is "wait, what can
        it delete?".
      */}
      <Stack gap={1}>
        <Text
          fontSize="xs"
          fontWeight="bold"
          letterSpacing="wider"
          textTransform="uppercase"
          color="fg.muted"
        >
          Data access
        </Text>
        {summary.length === 0 ? (
          <Text fontSize="sm" color="fg.muted">
            This agent cannot reach any table. It will not be able to answer questions about your
            records until something below is ticked.
          </Text>
        ) : (
          summary.map((sentence) => (
            <Text key={sentence} fontSize="sm">
              {sentence}
            </Text>
          ))
        )}
      </Stack>

      {state.error ? <FormAlert>{state.error}</FormAlert> : null}
      {state.ok && !dirty ? <FormAlert status="success">Access saved.</FormAlert> : null}

      <Table.Root size="sm">
        <Table.Header>
          <Table.Row bg="bg.subtle">
            <Table.ColumnHeader fontSize="xs" color="fg.muted">
              Table
            </Table.ColumnHeader>
            {ACCESS_ACTIONS.map((action) => (
              <Table.ColumnHeader
                key={action}
                textAlign="center"
                fontSize="xs"
                color="fg.muted"
                width="4rem"
              >
                {ACTION_LABELS[action]}
              </Table.ColumnHeader>
            ))}
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {collections.map((collection) => (
            <Table.Row key={collection.key}>
              <Table.Cell maxW="12rem" overflow="hidden">
                <Text fontSize="sm" truncate>
                  {collection.name}
                </Text>
              </Table.Cell>
              {ACCESS_ACTIONS.map((action) => (
                <Table.Cell key={action} textAlign="center">
                  <Checkbox
                    aria-label={`${ACTION_LABELS[action]} ${collection.name}`}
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

      <Stack gap={2}>
        <Text fontSize="xs" color="fg.subtle">
          Anything not ticked is invisible to the agent, not merely refused — it cannot discover
          that the table exists.
        </Text>
        <Text fontSize="xs" color="fg.subtle">
          Grants are a ceiling. At run time each one is intersected with what this workspace can
          actually reach, so a table shared in read-only stays read-only.
        </Text>
      </Stack>

      {canEdit ? (
        <Flex align="center" gap={2}>
          <ToolbarButton
            type="button"
            emphasis="primary"
            onClick={save}
            disabled={pending || !dirty}
          >
            <LuSave /> Save access
          </ToolbarButton>
          {!grantsAnything(grants) && dirty ? (
            <Text fontSize="xs" color="fg.muted">
              Saving with nothing ticked leaves the agent unable to reach any table.
            </Text>
          ) : null}
        </Flex>
      ) : null}
    </Stack>
  );
}
