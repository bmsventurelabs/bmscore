'use client';

import { useState, useTransition } from 'react';
import { Badge, Box, Field, Flex, Input, NativeSelect, Stack, Table, Text } from '@chakra-ui/react';
import { LuPlus, LuTrash2, LuUpload } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { ToolbarButton } from '@/components/ui/toolbar-button';
import type {
  ChannelProviderView,
  ChannelPublishPreview,
  ChannelView,
  CollectionView,
} from '@/lib/server/api';
import {
  channelPublishPreviewAction,
  createChannelAction,
  deleteChannelAction,
  publishChannelAction,
  type AgentState,
} from './actions';

/**
 * Where people outside the organisation can reach this agent.
 *
 * ## The thing this panel exists to make unmissable
 *
 * A channel is a new **caller** of an existing agent, not a new agent. So whatever the
 * agent can reach, anyone who can reach the address can use — through it. `linked` limits
 * who may start a conversation; it does not limit what the agent does once one starts.
 *
 * That is why publishing is a separate step with its own screen, and why the screen lists
 * the agent's grants rather than asking "are you sure?". The confirmation carries a
 * fingerprint of those grants, and the API refuses a stale one — so widening the agent
 * between reading the list and confirming it fails rather than quietly going live.
 *
 * ## Slack and Telegram are named, and named as unavailable
 *
 * Not hidden, and not greyed out with no explanation. `agent-config.tsx` records the rule:
 * a stub that lies about its own state is worse than an absent menu item. Both adapters
 * exist and are tested; neither has been proven against a real account, and a signature
 * check cannot be proven against a stub — so the panel says exactly that.
 */
export function AgentChannels({
  workspaceKey,
  agentKey,
  channels,
  providers,
  collections,
  canEdit,
}: {
  workspaceKey: string;
  agentKey: string;
  channels: ChannelView[];
  providers: ChannelProviderView[];
  collections: CollectionView[];
  canEdit: boolean;
}) {
  const [state, setState] = useState<AgentState>({});
  const [preview, setPreview] = useState<ChannelPublishPreview | null>(null);
  const [adding, setAdding] = useState(false);
  const [pending, startTransition] = useTransition();

  const mine = channels.filter((channel) => channel.agentKey === agentKey);
  const available = providers.filter((provider) => provider.available);

  function publish(channel: ChannelView, fingerprint: string) {
    startTransition(async () => {
      setState(await publishChannelAction(workspaceKey, channel.key, fingerprint));
      setPreview(null);
    });
  }

  function remove(channel: ChannelView) {
    startTransition(async () => {
      setState(await deleteChannelAction(workspaceKey, channel.key));
    });
  }

  return (
    <Stack gap={5} p={4}>
      {state.error ? <FormAlert>{state.error}</FormAlert> : null}

      <Text fontSize="sm" color="fg.muted">
        A channel lets people message this agent from outside the organisation. Anyone who can reach
        the address can use everything the agent can reach — the Access tab is what bounds a
        channel, not the channel itself.
      </Text>

      {mine.length === 0 ? (
        <Text fontSize="sm" color="fg.muted">
          This agent has no channels. The test chat beside this panel is the only way to reach it.
        </Text>
      ) : (
        <Table.Root size="sm" variant="outline">
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeader>Channel</Table.ColumnHeader>
              <Table.ColumnHeader>Who may write</Table.ColumnHeader>
              <Table.ColumnHeader>Status</Table.ColumnHeader>
              <Table.ColumnHeader />
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {mine.map((channel) => (
              <Table.Row key={channel.key}>
                <Table.Cell>
                  <Stack gap={0}>
                    <Text fontSize="sm" fontWeight="medium">
                      {channel.name}
                    </Text>
                    <Text fontSize="xs" color="fg.muted">
                      {channel.provider} · {channel.routeKey}
                    </Text>
                  </Stack>
                </Table.Cell>
                <Table.Cell>
                  <Text fontSize="sm">
                    {channel.admissionPolicy === 'public' ? 'Anyone' : 'Linked contacts only'}
                  </Text>
                </Table.Cell>
                <Table.Cell>
                  {channel.publishedAt ? (
                    <Badge colorPalette="green" size="sm">
                      Live
                    </Badge>
                  ) : (
                    <Badge size="sm">Not published</Badge>
                  )}
                </Table.Cell>
                <Table.Cell textAlign="end">
                  <Flex gap={2} justify="flex-end">
                    {canEdit && !channel.publishedAt ? (
                      <ToolbarButton
                        type="button"
                        emphasis="primary"
                        disabled={pending}
                        onClick={() => {
                          // Read at the moment of asking, not when the page rendered: the
                          // fingerprint has to describe the grants as they are now, which
                          // is the whole point of the gate.
                          startTransition(async () => {
                            const result = await channelPublishPreviewAction(
                              workspaceKey,
                              channel.key,
                            );
                            if (result.preview) setPreview(result.preview);
                            else setState({ error: result.error });
                          });
                        }}
                      >
                        <LuUpload /> Review and publish
                      </ToolbarButton>
                    ) : null}
                    {canEdit ? (
                      <ToolbarButton
                        type="button"
                        emphasis="outline"
                        disabled={pending}
                        onClick={() => {
                          remove(channel);
                        }}
                      >
                        <LuTrash2 /> Remove
                      </ToolbarButton>
                    ) : null}
                  </Flex>
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Root>
      )}

      {preview ? (
        <PublishGate
          preview={preview}
          pending={pending}
          onCancel={() => {
            setPreview(null);
          }}
          onConfirm={() => {
            const channel = mine.find((entry) => entry.key === preview.channel.key);
            if (channel) publish(channel, preview.grantsFingerprint);
          }}
        />
      ) : null}

      {canEdit && available.length > 0 ? (
        adding ? (
          <NewChannel
            providers={available}
            collections={collections}
            agentKey={agentKey}
            pending={pending}
            onCancel={() => {
              setAdding(false);
            }}
            onCreate={(input) => {
              startTransition(async () => {
                setState(await createChannelAction(workspaceKey, input));
                setAdding(false);
              });
            }}
          />
        ) : (
          <Box>
            <ToolbarButton
              type="button"
              emphasis="outline"
              onClick={() => {
                setAdding(true);
              }}
            >
              <LuPlus /> Add a channel
            </ToolbarButton>
          </Box>
        )
      ) : null}

      <UnavailableProviders providers={providers.filter((provider) => !provider.available)} />
    </Stack>
  );
}

/**
 * The publish gate.
 *
 * Lists the agent's grants rather than asking for confirmation in the abstract — "are you
 * sure?" is answerable without knowing anything, which is exactly the failure this is
 * meant to prevent.
 */
function PublishGate({
  preview,
  pending,
  onCancel,
  onConfirm,
}: {
  preview: ChannelPublishPreview;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { grants } = preview;

  return (
    <Box borderWidth="1px" borderRadius="l2" p={4} bg="bg.subtle">
      <Stack gap={3}>
        <Text fontWeight="semibold" fontSize="sm">
          Publishing “{preview.channel.name}”
        </Text>
        <Text fontSize="sm" color="fg.muted">
          {preview.note}
        </Text>

        <Stack gap={2} fontSize="sm">
          <GrantList label="Collections" items={grants.collections} />
          <GrantList label="Workflows it may start" items={grants.workflows} />
          <GrantList label="Connector operations" items={grants.connectors} />
        </Stack>

        {grants.writes ? (
          <Text fontSize="sm" color="fg.error">
            This agent can change data. A message on this channel can cause a write.
          </Text>
        ) : null}

        <Flex gap={2}>
          <ToolbarButton type="button" emphasis="primary" disabled={pending} onClick={onConfirm}>
            I have reviewed these — publish
          </ToolbarButton>
          <ToolbarButton type="button" emphasis="outline" disabled={pending} onClick={onCancel}>
            Cancel
          </ToolbarButton>
        </Flex>
      </Stack>
    </Box>
  );
}

function GrantList({ label, items }: { label: string; items: string[] }) {
  return (
    <Stack gap={0.5}>
      <Text fontWeight="medium">{label}</Text>
      <Text color="fg.muted">{items.length > 0 ? items.join(', ') : 'None'}</Text>
    </Stack>
  );
}

function NewChannel({
  providers,
  collections,
  agentKey,
  pending,
  onCancel,
  onCreate,
}: {
  providers: ChannelProviderView[];
  collections: CollectionView[];
  agentKey: string;
  pending: boolean;
  onCancel: () => void;
  onCreate: (input: {
    name: string;
    provider: string;
    routeKey: string;
    agentKey: string;
    admissionPolicy: 'linked' | 'public';
    contactCollection?: string;
    contactField?: string;
  }) => void;
}) {
  const [name, setName] = useState('');
  const [provider, setProvider] = useState(providers[0]?.key ?? 'whatsapp');
  const [routeKey, setRouteKey] = useState('');
  const [policy, setPolicy] = useState<'linked' | 'public'>('linked');
  const [collectionKey, setCollectionKey] = useState('');
  const [fieldKey, setFieldKey] = useState('');

  const fields = collections.find((entry) => entry.key === collectionKey)?.fields ?? [];

  return (
    <Box borderWidth="1px" borderRadius="l2" p={4}>
      <Stack gap={3}>
        <Field.Root>
          <Field.Label>Name</Field.Label>
          <Input
            size="sm"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
            placeholder="Support line"
          />
        </Field.Root>

        <Field.Root>
          <Field.Label>Provider</Field.Label>
          <NativeSelect.Root size="sm">
            <NativeSelect.Field
              value={provider}
              onChange={(event) => {
                setProvider(event.target.value);
              }}
            >
              {providers.map((entry) => (
                <option key={entry.key} value={entry.key}>
                  {entry.label}
                </option>
              ))}
            </NativeSelect.Field>
          </NativeSelect.Root>
        </Field.Root>

        <Field.Root>
          <Field.Label>Your address on {provider}</Field.Label>
          <Input
            size="sm"
            value={routeKey}
            onChange={(event) => {
              setRouteKey(event.target.value);
            }}
            placeholder="Phone number ID from the Meta app dashboard"
          />
          {/* Ours, never a customer's — the whole routing model depends on it. */}
          <Field.HelperText>
            The identifier for the number customers message, not a customer&apos;s number.
          </Field.HelperText>
        </Field.Root>

        <Field.Root>
          <Field.Label>Who may write to it</Field.Label>
          <NativeSelect.Root size="sm">
            <NativeSelect.Field
              value={policy}
              onChange={(event) => {
                setPolicy(event.target.value as 'linked' | 'public');
              }}
            >
              <option value="linked">Linked contacts only</option>
              <option value="public">Anyone</option>
            </NativeSelect.Field>
          </NativeSelect.Root>
          <Field.HelperText>
            This decides who may start a conversation. It does not change what the agent can do once
            one starts.
          </Field.HelperText>
        </Field.Root>

        {policy === 'linked' ? (
          <Flex gap={3}>
            <Field.Root>
              <Field.Label>Match against</Field.Label>
              <NativeSelect.Root size="sm">
                <NativeSelect.Field
                  value={collectionKey}
                  onChange={(event) => {
                    setCollectionKey(event.target.value);
                    setFieldKey('');
                  }}
                >
                  <option value="">Organisation members only</option>
                  {collections.map((entry) => (
                    <option key={entry.key} value={entry.key}>
                      {entry.name}
                    </option>
                  ))}
                </NativeSelect.Field>
              </NativeSelect.Root>
            </Field.Root>

            {collectionKey ? (
              <Field.Root>
                <Field.Label>Field holding the address</Field.Label>
                <NativeSelect.Root size="sm">
                  <NativeSelect.Field
                    value={fieldKey}
                    onChange={(event) => {
                      setFieldKey(event.target.value);
                    }}
                  >
                    <option value="">Choose a field</option>
                    {fields.map((field) => (
                      <option key={field.key} value={field.key}>
                        {field.name}
                      </option>
                    ))}
                  </NativeSelect.Field>
                </NativeSelect.Root>
              </Field.Root>
            ) : null}
          </Flex>
        ) : null}

        <Flex gap={2}>
          <ToolbarButton
            type="button"
            emphasis="primary"
            disabled={pending || !name || !routeKey}
            onClick={() => {
              onCreate({
                name,
                provider,
                routeKey,
                agentKey,
                admissionPolicy: policy,
                ...(collectionKey && fieldKey
                  ? { contactCollection: collectionKey, contactField: fieldKey }
                  : {}),
              });
            }}
          >
            Create
          </ToolbarButton>
          <ToolbarButton type="button" emphasis="outline" disabled={pending} onClick={onCancel}>
            Cancel
          </ToolbarButton>
        </Flex>
      </Stack>
    </Box>
  );
}

/**
 * Named, and named as unavailable.
 *
 * Both adapters are written and tested against recorded payloads. Neither has been driven
 * against a real account, and a signature check is exactly the thing a stub cannot prove —
 * so the honest state is "written, not shipped", said in words.
 */
function UnavailableProviders({ providers }: { providers: ChannelProviderView[] }) {
  if (providers.length === 0) return null;

  return (
    <Box borderTopWidth="1px" pt={3}>
      <Text fontSize="sm" color="fg.muted">
        {providers.map((provider) => provider.label).join(' and ')}{' '}
        {providers.length === 1 ? 'has an adapter that is' : 'have adapters that are'} written and
        tested but not shipped: neither has been verified end to end against a real account, and a
        signature check cannot be proven against a stub. They are one file each when that changes.
      </Text>
    </Box>
  );
}
