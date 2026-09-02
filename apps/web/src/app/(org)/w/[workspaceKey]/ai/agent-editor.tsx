'use client';

import { useState, useTransition } from 'react';
import { Box, Flex, Icon, Splitter } from '@chakra-ui/react';
import { LuArchive, LuSave, LuUpload } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { BELOW_LG, useMediaQuery } from '@/components/use-media-query';
import { EditorHeader, EditorSurface } from '@/components/editor';
import { PublishBadge } from '@/components/publish-state';
import { ToolbarButton } from '@/components/ui/toolbar-button';
import type {
  AgentDetailView,
  AgentThreadView,
  ChannelProviderView,
  ChannelView,
  CollectionView,
  ModelOption,
} from '@/lib/server/api';
import { AgentConfig, type AgentDraft } from './agent-config';
import { ChatPanel } from './chat-panel';
import {
  archiveAgentAction,
  publishAgentAction,
  updateAgentAction,
  type AgentState,
} from './actions';

/**
 * The agent editor: test on the left, configure on the right.
 *
 * ## Why they are side by side
 *
 * Chat used to be a *tab* beside Access and Channels, which made the loop this screen
 * exists for — edit, test, edit, test — a sequence of context switches: change the
 * instructions, switch tab, lose sight of what you changed, ask, switch back, try to
 * remember. Putting them side by side is the whole point of the layout, and is why the
 * split is the first thing below the header rather than something inside a tab.
 *
 * ## Why a splitter rather than `1fr 1fr`
 *
 * Which half matters depends on what you are doing. Writing instructions wants the
 * editor; checking whether they worked wants the transcript. A fixed grid picks for you
 * forever. Chakra's `Splitter` is already in the dependency tree, so this needs no second
 * split-pane library.
 *
 * ## Below a usable width
 *
 * Two panes that both go under about 22rem are worse than one — the transcript wraps to
 * three words a line and the instructions box becomes a slot. Under `lg` the split is
 * replaced by two local modes, which is a mode switch rather than a squeeze.
 *
 * The check runs after mount and defaults to the wide layout, so the server render is
 * stable and matches what a desktop gets — the same reasoning `responsive-shell.tsx`
 * gives for reading `localStorage` in an effect rather than during render.
 */
export function AgentEditor({
  workspaceKey,
  agent,
  models,
  collections,
  threads,
  channels,
  channelProviders,
  canEdit,
}: {
  workspaceKey: string;
  agent: AgentDetailView;
  models: ModelOption[];
  collections: CollectionView[];
  threads: AgentThreadView[];
  channels: ChannelView[];
  channelProviders: ChannelProviderView[];
  canEdit: boolean;
}) {
  const source = agent.draft ?? agent.published;
  const [draft, setDraft] = useState<AgentDraft>({
    name: agent.name,
    description: agent.description ?? '',
    instructions: source?.instructions ?? '',
    model: source?.model ?? models.find((model) => model.default)?.key ?? '',
    temperature: source?.config.temperature ?? 0.2,
    memoryEnabled: source?.config.memoryEnabled ?? true,
    canRequestApproval: Boolean(
      (source?.config as { canRequestApproval?: boolean } | undefined)?.canRequestApproval,
    ),
  });
  const [dirty, setDirty] = useState(false);
  const [state, setState] = useState<AgentState>({});
  const [pending, startTransition] = useTransition();
  const [mode, setMode] = useState<'chat' | 'config'>('config');
  const narrow = useMediaQuery(BELOW_LG);

  const unpublished = agent.latestVersion !== agent.publishedVersion;

  function edit<K extends keyof AgentDraft>(key: K, value: AgentDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
    setState({});
  }

  function save() {
    startTransition(async () => {
      const result = await updateAgentAction(workspaceKey, agent.key, {
        name: draft.name,
        description: draft.description || null,
        instructions: draft.instructions,
        model: draft.model,
        config: {
          temperature: draft.temperature,
          memoryEnabled: draft.memoryEnabled,
          canRequestApproval: draft.canRequestApproval,
        },
      });
      setState(result);
      if (result.ok) setDirty(false);
    });
  }

  function publish() {
    startTransition(async () => setState(await publishAgentAction(workspaceKey, agent.key)));
  }

  function archive() {
    startTransition(async () => setState(await archiveAgentAction(workspaceKey, agent.key)));
  }

  const chat = (
    <ChatPanel
      workspaceKey={workspaceKey}
      agentKey={agent.key}
      threads={threads}
      published={Boolean(agent.publishedVersion)}
    />
  );

  const config = (
    <AgentConfig
      draft={draft}
      onChange={edit}
      models={models}
      canEdit={canEdit}
      workspaceKey={workspaceKey}
      agentKey={agent.key}
      collections={collections}
      permissions={agent.permissions}
      channels={channels}
      channelProviders={channelProviders}
    />
  );

  return (
    <EditorSurface.Root scroll="contain">
      <EditorHeader
        title={agent.name}
        subtitle={agent.key}
        status={
          <PublishBadge
            publishedVersion={agent.publishedVersion}
            latestVersion={agent.latestVersion}
            dirty={dirty}
            isEnabled={agent.status !== 'archived'}
          />
        }
        actions={
          canEdit ? (
            <>
              <ToolbarButton
                type="button"
                emphasis="outline"
                onClick={save}
                disabled={pending || !dirty}
              >
                <Icon asChild boxSize={3.5}>
                  <LuSave />
                </Icon>
                Save
              </ToolbarButton>
              <ToolbarButton
                type="button"
                emphasis="primary"
                onClick={publish}
                disabled={pending || dirty || !unpublished}
                title={dirty ? 'Save first — publishing takes the saved draft' : undefined}
              >
                <Icon asChild boxSize={3.5}>
                  <LuUpload />
                </Icon>
                Publish
              </ToolbarButton>
              {agent.status !== 'archived' ? (
                <ToolbarButton
                  type="button"
                  onClick={archive}
                  disabled={pending}
                  aria-label="Archive this agent"
                >
                  <Icon asChild boxSize={3.5}>
                    <LuArchive />
                  </Icon>
                </ToolbarButton>
              ) : null}
            </>
          ) : null
        }
      />

      {state.error || (state.ok && !dirty) ? (
        <Box px={4} pt={3} flexShrink={0}>
          {state.error ? (
            <FormAlert>
              {state.error}
              {state.hint ? ` ${state.hint}` : ''}
            </FormAlert>
          ) : (
            <FormAlert status="success">Saved.</FormAlert>
          )}
        </Box>
      ) : null}

      <EditorSurface.Body>
        {narrow ? (
          <>
            {/*
              Two modes, not two shrunken panes. The switch sits above the content rather
              than in the header so it stays reachable when the header's actions wrap.
            */}
            <Flex
              flexShrink={0}
              gap={1}
              px={3}
              py={2}
              borderBottomWidth="1px"
              borderColor="border"
              role="tablist"
              aria-label="Agent editor view"
            >
              {(['chat', 'config'] as const).map((value) => (
                <ToolbarButton
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={mode === value}
                  data-selected={mode === value ? '' : undefined}
                  onClick={() => setMode(value)}
                >
                  {value === 'chat' ? 'Chat' : 'Configure'}
                </ToolbarButton>
              ))}
            </Flex>
            <Box flex="1" minH={0} display="flex" flexDirection="column">
              {mode === 'chat' ? chat : config}
            </Box>
          </>
        ) : (
          <Splitter.Root
            flex="1"
            minH={0}
            orientation="horizontal"
            /*
              Minimums, not just a starting split, and they are deliberately generous.

              A first pass allowed the chat down to 25%, which on a 1100px pane is about
              230px — the greeting wrapped to three words a line and the composer became a
              slot. The floor has to be the width at which a pane still does its job, not
              the width at which it still renders, or the handle lets somebody build a
              layout they immediately have to undo.
            */
            panels={[
              { id: 'chat', minSize: 32 },
              { id: 'config', minSize: 36 },
            ]}
            defaultSize={[50, 50]}
          >
            <Splitter.Panel id="chat" display="flex" flexDirection="column" minW={0}>
              {chat}
            </Splitter.Panel>
            <Splitter.ResizeTrigger
              id="chat:config"
              aria-label="Resize the chat and configuration panes"
              bg="border"
              width="1px"
              _hover={{ bg: 'brand.primary' }}
              _active={{ bg: 'brand.primary' }}
            />
            <Splitter.Panel id="config" display="flex" flexDirection="column" minW={0}>
              {config}
            </Splitter.Panel>
          </Splitter.Root>
        )}
      </EditorSurface.Body>
    </EditorSurface.Root>
  );
}
