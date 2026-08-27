'use client';

import { useState, useTransition } from 'react';
import {
  Badge,
  Box,
  Button,
  Field,
  Flex,
  Input,
  NativeSelect,
  Slider,
  Stack,
  Text,
  Textarea,
} from '@chakra-ui/react';
import { LuArchive, LuSave, LuUpload } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { Checkbox } from '@/components/ui/checkbox';
import type { AgentDetailView, ModelOption } from '@/lib/server/api';
import {
  archiveAgentAction,
  publishAgentAction,
  updateAgentAction,
  type AgentState,
} from './actions';

const MAX_INSTRUCTIONS = 20_000;

interface Draft {
  name: string;
  description: string;
  instructions: string;
  model: string;
  temperature: number;
  memoryEnabled: boolean;
  canRequestApproval: boolean;
}

/**
 * The agent's configuration.
 *
 * Everything here is one of the fields the backend actually stores: the agent row's name
 * and description, and the version's instructions, model and config. Nothing else is a
 * setting — `agent_type` is fixed at `standard`, and the tool list is a hard-coded
 * registry, not something a tenant composes.
 *
 * Saving writes the **draft**; a published version is never mutated. Publish is a
 * separate button because otherwise typing in the instructions box would change what is
 * answering people.
 */
export function AgentForm({
  workspaceKey,
  agent,
  models,
  canEdit,
}: {
  workspaceKey: string;
  agent: AgentDetailView;
  models: ModelOption[];
  canEdit: boolean;
}) {
  const source = agent.draft ?? agent.published;
  const [draft, setDraft] = useState<Draft>({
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

  const unpublished = agent.latestVersion !== agent.publishedVersion;

  function edit<K extends keyof Draft>(key: K, value: Draft[K]) {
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
    startTransition(async () => {
      setState(await publishAgentAction(workspaceKey, agent.key));
    });
  }

  function archive() {
    startTransition(async () => {
      setState(await archiveAgentAction(workspaceKey, agent.key));
    });
  }

  return (
    <Flex direction="column" height="full" minH={0}>
      <Flex
        align="center"
        justify="space-between"
        gap={3}
        rowGap={2}
        wrap="wrap"
        px={4}
        py={3}
        borderBottomWidth="1px"
        borderColor="border"
        flexShrink={0}
      >
        <Stack gap={0} minW={0}>
          <Flex align="center" gap={2}>
            <Text fontWeight="semibold" truncate>
              {agent.name}
            </Text>
            {agent.publishedVersion ? (
              <Badge size="sm" colorPalette="green" variant="subtle">
                live v{agent.publishedVersion}
              </Badge>
            ) : (
              <Badge size="sm" variant="subtle">
                {agent.status}
              </Badge>
            )}
            {dirty ? (
              <Badge size="sm" colorPalette="orange" variant="subtle">
                unsaved
              </Badge>
            ) : unpublished ? (
              <Badge size="sm" colorPalette="orange" variant="subtle">
                draft ahead
              </Badge>
            ) : null}
          </Flex>
          <Text fontSize="xs" color="fg.muted" fontFamily="mono" truncate>
            {agent.key}
          </Text>
        </Stack>

        {canEdit ? (
          <Flex gap={2} flexShrink={0}>
            <Button size="xs" variant="outline" onClick={save} loading={pending} disabled={!dirty}>
              <LuSave /> Save
            </Button>
            <Button
              size="xs"
              onClick={publish}
              loading={pending}
              disabled={dirty || !unpublished}
              title={dirty ? 'Save first — publishing takes the saved draft' : undefined}
            >
              <LuUpload /> Publish
            </Button>
            {agent.status !== 'archived' ? (
              <Button size="xs" variant="ghost" onClick={archive} loading={pending}>
                <LuArchive />
              </Button>
            ) : null}
          </Flex>
        ) : null}
      </Flex>

      <Box flex="1" minH={0} overflowY="auto" px={4} py={4}>
        <Stack gap={5} maxW="42rem">
          {state.error ? (
            <FormAlert>
              {state.error}
              {state.hint ? ` ${state.hint}` : ''}
            </FormAlert>
          ) : null}
          {state.ok && !dirty ? <FormAlert status="success">Saved.</FormAlert> : null}

          <Field.Root required>
            <Field.Label>
              Name <Field.RequiredIndicator />
            </Field.Label>
            <Input
              size="sm"
              maxLength={200}
              value={draft.name}
              disabled={!canEdit}
              onChange={(event) => edit('name', event.target.value)}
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
              onChange={(event) => edit('description', event.target.value)}
            />
            <Field.HelperText>For people, not for the agent.</Field.HelperText>
          </Field.Root>

          <Field.Root>
            <Field.Label>Instructions</Field.Label>
            <Textarea
              size="sm"
              rows={12}
              maxLength={MAX_INSTRUCTIONS}
              value={draft.instructions}
              disabled={!canEdit}
              onChange={(event) => edit('instructions', event.target.value)}
              placeholder="How should this agent behave? What is it for, and what should it not do?"
            />
            <Field.HelperText>
              {draft.instructions.length.toLocaleString()} / {MAX_INSTRUCTIONS.toLocaleString()}{' '}
              characters. Instructions are not authorisation — what the agent may touch is set on
              the Access tab.
            </Field.HelperText>
          </Field.Root>

          <Field.Root>
            <Field.Label>Model</Field.Label>
            <NativeSelect.Root size="sm" disabled={!canEdit}>
              <NativeSelect.Field
                value={draft.model}
                onChange={(event) => edit('model', event.target.value)}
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
            <Field.Label>Temperature</Field.Label>
            <Slider.Root
              size="sm"
              min={0}
              max={1}
              step={0.05}
              width="full"
              maxW="20rem"
              value={[draft.temperature]}
              disabled={!canEdit}
              onValueChange={(event) => edit('temperature', event.value[0] ?? 0)}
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
              onCheckedChange={(event) => edit('memoryEnabled', event.checked === true)}
            >
              Remember the conversation
            </Checkbox>
            <Text fontSize="xs" color="fg.muted" pl={6} mt={-1.5}>
              Off means every message starts fresh, with no memory of the last one.
            </Text>

            <Checkbox
              checked={draft.canRequestApproval}
              disabled={!canEdit}
              onCheckedChange={(event) => edit('canRequestApproval', event.checked === true)}
            >
              May ask a person to approve something
            </Checkbox>
            <Text fontSize="xs" color="fg.muted" pl={6} mt={-1.5}>
              Adds the approval tool. Requests appear under Approvals on the organisation dashboard.
            </Text>
          </Stack>
        </Stack>
      </Box>
    </Flex>
  );
}
