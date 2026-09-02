'use client';

import {
  Box,
  Field,
  Flex,
  Icon,
  Input,
  NativeSelect,
  Slider,
  Stack,
  Tabs,
  Text,
  Textarea,
} from '@chakra-ui/react';
import { LuBookOpen } from 'react-icons/lu';
import { Checkbox } from '@/components/ui/checkbox';
import type {
  AgentPermissionView,
  ChannelProviderView,
  ChannelView,
  CollectionView,
  ModelOption,
} from '@/lib/server/api';
import { AgentAccess } from './agent-access';
import { AgentChannels } from './agent-channels';

export const MAX_INSTRUCTIONS = 20_000;

export interface AgentDraft {
  name: string;
  description: string;
  instructions: string;
  model: string;
  temperature: number;
  memoryEnabled: boolean;
  canRequestApproval: boolean;
}

/**
 * Everything about the agent that is not the conversation.
 *
 * ## Five tabs, and why not the eleven the fields would suggest
 *
 * The configuration is a dozen fields across two API resources — the agent row's name and
 * description, the version's instructions, model and config, and a separate permissions
 * endpoint. Laid out flat that is a settings page nobody reads. Grouped by *what question
 * it answers*, it is five:
 *
 *   Instructions — what should it do?
 *   Access       — what may it touch?
 *   Knowledge    — what else may it read?
 *   Channels     — where can people reach it?
 *   Settings     — how should it behave?
 *
 * **Knowledge** still has no backend at all, and says so rather than showing an empty list
 * that implies documents could be added. `empty-state.tsx` records why a stub that lies
 * about its own state is worse than an absent menu item; the same reasoning keeps it here,
 * visible and honest, rather than hidden so the shape of the product is a surprise later.
 *
 * **Channels** stopped being one of those in Stage 15. It now creates real WhatsApp
 * channels — and applies the same honesty rule one level down, naming Slack and Telegram
 * as written-but-not-shipped rather than greying them out with no explanation.
 *
 * Instructions is first and dominant: it is the field that decides what the agent is, and
 * the one people come back to. Model and temperature are settings — they matter once.
 */
export function AgentConfig({
  draft,
  onChange,
  models,
  canEdit,
  workspaceKey,
  agentKey,
  collections,
  permissions,
  channels,
  channelProviders,
}: {
  draft: AgentDraft;
  onChange: <K extends keyof AgentDraft>(key: K, value: AgentDraft[K]) => void;
  models: ModelOption[];
  canEdit: boolean;
  workspaceKey: string;
  agentKey: string;
  collections: CollectionView[];
  permissions: AgentPermissionView[];
  channels: ChannelView[];
  channelProviders: ChannelProviderView[];
}) {
  return (
    <Tabs.Root
      defaultValue="instructions"
      height="full"
      display="flex"
      flexDirection="column"
      minH={0}
      size="sm"
    >
      {/*
        `& > *: flexShrink 0` is what makes `overflowX: auto` mean anything here.

        A flex child shrinks below its content by default, so five labels in a pane the
        splitter has narrowed do not scroll — they compress into each other until
        "InstructionsAccessKnowledge" runs off the edge as one word. Refusing to shrink is
        what turns that into a scroll, which is the honest answer when five tabs genuinely
        do not fit.
      */}
      <Tabs.List
        flexShrink={0}
        px={3}
        pt={2}
        overflowX="auto"
        overflowY="hidden"
        css={{ '& > *': { flexShrink: 0 } }}
      >
        <Tabs.Trigger value="instructions">Instructions</Tabs.Trigger>
        <Tabs.Trigger value="access">Access</Tabs.Trigger>
        <Tabs.Trigger value="knowledge">Knowledge</Tabs.Trigger>
        <Tabs.Trigger value="channels">Channels</Tabs.Trigger>
        <Tabs.Trigger value="settings">Settings</Tabs.Trigger>
      </Tabs.List>

      {/*
        Instructions gets the whole panel: the editor is `flex: 1`, so it grows with the
        splitter rather than sitting in a fixed twelve-row box with dead space under it.
      */}
      <Tabs.Content
        value="instructions"
        flex="1"
        minH={0}
        p={0}
        display="flex"
        flexDirection="column"
      >
        <Stack gap={4} p={4} flex="1" minH={0}>
          <Field.Root required>
            <Field.Label>
              Name <Field.RequiredIndicator />
            </Field.Label>
            <Input
              size="sm"
              maxLength={200}
              value={draft.name}
              disabled={!canEdit}
              onChange={(event) => onChange('name', event.target.value)}
            />
          </Field.Root>

          <Field.Root>
            <Field.Label>Description</Field.Label>
            <Textarea
              size="sm"
              rows={2}
              maxLength={2000}
              value={draft.description}
              disabled={!canEdit}
              onChange={(event) => onChange('description', event.target.value)}
            />
            <Field.HelperText>For people, not for the agent.</Field.HelperText>
          </Field.Root>

          <Field.Root flex="1" minH="10rem" display="flex" flexDirection="column">
            <Field.Label>Instructions</Field.Label>
            <Textarea
              size="sm"
              flex="1"
              minH="8rem"
              resize="none"
              maxLength={MAX_INSTRUCTIONS}
              value={draft.instructions}
              disabled={!canEdit}
              onChange={(event) => onChange('instructions', event.target.value)}
              placeholder="How should this agent behave? What is it for, and what should it not do?"
            />
            <Field.HelperText>
              {draft.instructions.length.toLocaleString()} / {MAX_INSTRUCTIONS.toLocaleString()}{' '}
              characters. Instructions are not authorisation — what the agent may touch is set on
              Access.
            </Field.HelperText>
          </Field.Root>
        </Stack>
      </Tabs.Content>

      <Tabs.Content value="access" flex="1" minH={0} overflowY="auto" p={0}>
        <AgentAccess
          workspaceKey={workspaceKey}
          agentKey={agentKey}
          collections={collections}
          permissions={permissions}
          canEdit={canEdit}
        />
      </Tabs.Content>

      <Tabs.Content value="knowledge" flex="1" minH={0} overflowY="auto" p={0}>
        {/*
          There is no agent-file subsystem anywhere in the platform: no upload path, no
          index, no retrieval tool. The tab exists because it is part of the intended shape
          of this screen, and it says what is actually true rather than showing an empty
          list that implies documents could be added.
        */}
        <ComingSoon
          icon={<LuBookOpen />}
          title="Knowledge is not available yet"
          description="An agent works from its instructions and the tables you grant it on Access. There is no way to attach documents for it to read — no upload, no index, no retrieval."
        />
      </Tabs.Content>

      <Tabs.Content value="channels" flex="1" minH={0} overflowY="auto" p={0}>
        <AgentChannels
          workspaceKey={workspaceKey}
          agentKey={agentKey}
          channels={channels}
          providers={channelProviders}
          collections={collections}
          canEdit={canEdit}
        />
      </Tabs.Content>

      <Tabs.Content value="settings" flex="1" minH={0} overflowY="auto" p={0}>
        <Stack gap={5} p={4}>
          <Field.Root>
            <Field.Label>Model</Field.Label>
            <NativeSelect.Root size="sm" disabled={!canEdit}>
              <NativeSelect.Field
                value={draft.model}
                onChange={(event) => onChange('model', event.target.value)}
              >
                {models.map((model) => (
                  <option key={model.key} value={model.key}>
                    {model.label} · {model.tier}
                    {model.default ? ' (default)' : ''}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
            <Field.HelperText>
              Chosen from the models this deployment allows; the list is operator-controlled.
            </Field.HelperText>
          </Field.Root>

          <Field.Root>
            <Field.Label>Creativity</Field.Label>
            <Slider.Root
              size="sm"
              min={0}
              max={1}
              step={0.05}
              width="full"
              value={[draft.temperature]}
              disabled={!canEdit}
              onValueChange={(event) => onChange('temperature', event.value[0] ?? 0)}
            >
              <Slider.Control>
                <Slider.Track>
                  <Slider.Range />
                </Slider.Track>
                <Slider.Thumbs />
              </Slider.Control>
            </Slider.Root>
            <Field.HelperText>
              {draft.temperature.toFixed(2)} — lower is steadier, higher is more varied.
            </Field.HelperText>
          </Field.Root>

          <Stack gap={2.5}>
            <Checkbox
              checked={draft.memoryEnabled}
              disabled={!canEdit}
              onCheckedChange={(event) => onChange('memoryEnabled', event.checked === true)}
            >
              Remember the conversation
            </Checkbox>
            <Text fontSize="xs" color="fg.muted" pl={6} mt={-1.5}>
              Off means every message starts fresh, with no memory of the last one.
            </Text>

            <Checkbox
              checked={draft.canRequestApproval}
              disabled={!canEdit}
              onCheckedChange={(event) => onChange('canRequestApproval', event.checked === true)}
            >
              May ask a person to approve something
            </Checkbox>
            <Text fontSize="xs" color="fg.muted" pl={6} mt={-1.5}>
              Adds the approval tool. Requests appear under Approvals on the organisation dashboard.
            </Text>
          </Stack>
        </Stack>
      </Tabs.Content>
    </Tabs.Root>
  );
}

/**
 * A tab whose feature does not exist.
 *
 * Says what is true, and what to do instead. It never names a provider that cannot be
 * connected — a stub that lies about its own state is worse than an absent menu item.
 */
function ComingSoon({
  icon,
  title,
  description,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
}) {
  return (
    <Flex align="center" justify="center" minH="16rem" p={8}>
      <Stack align="center" textAlign="center" gap={3} maxW="sm">
        <Box
          display="flex"
          alignItems="center"
          justifyContent="center"
          boxSize={11}
          borderRadius="l3"
          bg="bg.subtle"
          color="fg.muted"
        >
          <Icon asChild boxSize={5}>
            {icon}
          </Icon>
        </Box>
        <Stack gap={1}>
          <Text fontWeight="semibold" fontSize="sm">
            {title}
          </Text>
          <Text fontSize="sm" color="fg.muted">
            {description}
          </Text>
        </Stack>
      </Stack>
    </Flex>
  );
}
