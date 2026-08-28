'use client';

import { useEffect, useMemo, useState, useTransition } from 'react';
import { Badge, Box, Button, FloatingPanel, Flex, Portal, Stack, Text } from '@chakra-ui/react';
import { LuMaximize2, LuMinus, LuPlay, LuSave, LuSettings2, LuUpload, LuX } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { StatusBadge } from '@/components/status-badge';
import { useDisplayPreferences } from '@/components/display-preferences';
import { formatInstant } from '@/lib/format';
import type {
  AgentSummaryView,
  CollectionView,
  WorkflowRunView,
  WorkflowSummaryView,
  WorkflowTriggerView,
} from '@/lib/server/api';
import {
  MAX_STEPS,
  STEP_LABELS,
  definitionProblems,
  insertOnEdge,
  newStep,
  nextStepId,
  removeStep,
  updateStep,
  type StepType,
  type WorkflowDefinition,
  type WorkflowStep,
} from '@/lib/workflow';
import { FlowCanvas, type AddTarget } from './flow-canvas';
import { PropertiesPanel, type BuilderContext } from './properties-panel';
import { TriggerProperties } from './trigger-properties';
import {
  publishDefinitionAction,
  runAutomationAction,
  saveDefinitionAction,
  type AutomationState,
} from './actions';

interface BuilderProps {
  workspaceKey: string;
  workflow: WorkflowSummaryView;
  triggers: WorkflowTriggerView[];
  initialDefinition: WorkflowDefinition | null;
  latestVersion: number | null;
  collections: CollectionView[];
  agents: AgentSummaryView[];
  workflows: WorkflowSummaryView[];
  runs: WorkflowRunView[];
  canEdit: boolean;
}

const EMPTY: WorkflowDefinition = { steps: [] };
const PANEL_WIDTH = 340;
const PANEL_HEIGHT = 460;

/**
 * The middle and right columns: the canvas and the selected node's properties.
 *
 * The definition is held here as a draft. Saving writes a *new version* rather than
 * overwriting one, and publishing is a separate act naming the version to run — that is
 * the backend's model, and collapsing the two would mean editing a node quietly changed
 * what is running in production.
 *
 * Triggers are deliberately not part of this draft. They are rows of their own and the
 * trigger panel saves them immediately; a draft that swallowed them would lose them on
 * every discarded edit.
 */
export function Builder({
  workspaceKey,
  workflow,
  triggers,
  initialDefinition,
  latestVersion,
  collections,
  agents,
  workflows,
  runs,
  canEdit,
}: BuilderProps) {
  const [definition, setDefinition] = useState<WorkflowDefinition>(initialDefinition ?? EMPTY);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [state, setState] = useState<AutomationState>({});
  const [panelOpen, setPanelOpen] = useState(true);
  /*
    The panel floats in viewport coordinates, so where it should sit depends on the
    window — which the server does not have. Rendering it only after mount keeps the
    position out of the server's output rather than having it hydrate somewhere else.
  */
  const [panelOrigin, setPanelOrigin] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    setPanelOrigin({ x: Math.max(16, window.innerWidth - PANEL_WIDTH - 24), y: 96 });
  }, []);
  const [pending, startTransition] = useTransition();
  const preferences = useDisplayPreferences();

  const selected = definition.steps.find((step) => step.id === selectedId) ?? null;
  const problems = useMemo(() => definitionProblems(definition), [definition]);

  const context: BuilderContext = { collections, agents, workflows };
  // A version has to exist before it can be published, and it is the newest *saved* one
  // that gets published — not the draft on screen.
  const publishable = dirty ? null : latestVersion;

  function edit(next: WorkflowDefinition) {
    setDefinition(next);
    setDirty(true);
    setState({});
  }

  function add(target: AddTarget, type: StepType) {
    const step = newStep(type, nextStepId(definition.steps));
    edit(insertOnEdge(definition, target.parentId, target.edge, step));
    select(step.id);
  }

  // Selecting anything brings the panel back. A closed panel would otherwise make every
  // node look inert — you click one and nothing happens.
  function select(id: string | null) {
    setSelectedId(id);
    setPanelOpen(true);
  }

  function patch(id: string, changes: Partial<WorkflowStep>) {
    edit(updateStep(definition, id, changes));
  }

  function drop(id: string) {
    edit(removeStep(definition, id));
    setSelectedId(null);
  }

  function save() {
    startTransition(async () => {
      const result = await saveDefinitionAction(workspaceKey, workflow.key, definition);
      setState(result);
      if (result.ok) setDirty(false);
    });
  }

  function publish() {
    if (!publishable) return;
    startTransition(async () => {
      setState(await publishDefinitionAction(workspaceKey, workflow.key, publishable));
    });
  }

  function run() {
    const formData = new FormData();
    formData.set('workspace_key', workspaceKey);
    formData.set('workflow_key', workflow.key);
    startTransition(async () => {
      setState(await runAutomationAction({}, formData));
    });
  }

  const triggerSummary =
    triggers.length === 0
      ? 'No trigger yet'
      : triggers.length === 1
        ? (triggers[0]!.triggerType ?? '')
        : `${triggers.length} triggers`;

  return (
    <Flex flex="1" minW={0} minH={0}>
      {/* Middle column: the canvas. */}
      <Flex direction="column" flex="1" minW={0} minH={0}>
        {/*
          Wraps rather than overflows. Three columns need width, and on a narrow screen
          the buttons have to drop under the title instead of spilling into the panel
          beside them.
        */}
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
                {workflow.name}
              </Text>
              {workflow.currentVersion ? (
                <Badge size="sm" colorPalette="green" variant="subtle">
                  live v{workflow.currentVersion}
                </Badge>
              ) : (
                <Badge size="sm" variant="subtle">
                  not published
                </Badge>
              )}
              {dirty ? (
                <Badge size="sm" colorPalette="orange" variant="subtle">
                  unsaved
                </Badge>
              ) : null}
            </Flex>
            <Text fontSize="xs" color="fg.muted" fontFamily="mono" truncate>
              {workflow.key}
            </Text>
          </Stack>

          <Flex gap={2} flexShrink={0}>
            {panelOpen ? null : (
              <Button size="xs" variant="outline" onClick={() => setPanelOpen(true)}>
                <LuSettings2 /> Properties
              </Button>
            )}
            <Button
              size="xs"
              variant="outline"
              onClick={run}
              loading={pending}
              disabled={!workflow.currentVersion}
              title={
                workflow.currentVersion
                  ? 'Run the published version once'
                  : 'Publish a version before running'
              }
            >
              <LuPlay /> Run
            </Button>
            {canEdit ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={save}
                  loading={pending}
                  disabled={!dirty || problems.length > 0}
                >
                  <LuSave /> Save
                </Button>
                <Button
                  size="xs"
                  onClick={publish}
                  loading={pending}
                  disabled={!publishable}
                  title={dirty ? 'Save first — publishing names a saved version' : undefined}
                >
                  <LuUpload /> Publish{publishable ? ` v${publishable}` : ''}
                </Button>
              </>
            ) : null}
          </Flex>
        </Flex>

        {state.error || state.ok ? (
          <Box px={4} pt={3} flexShrink={0}>
            {state.error ? (
              <FormAlert>{state.error}</FormAlert>
            ) : (
              <FormAlert status="success">Done.</FormAlert>
            )}
          </Box>
        ) : null}

        {problems.length > 0 && dirty ? (
          <Box px={4} pt={3} flexShrink={0}>
            <FormAlert status="info">
              {problems.length === 1
                ? problems[0]
                : `${problems.length} steps need attention: ${problems.join(' ')}`}
            </FormAlert>
          </Box>
        ) : null}

        <Box data-canvas="" flex="1" minH={0} position="relative">
          <FlowCanvas
            definition={definition}
            triggerSummary={triggerSummary}
            triggerCount={triggers.length}
            selectedId={selectedId}
            onSelect={select}
            onAdd={add}
            canEdit={canEdit}
            atStepLimit={definition.steps.length >= MAX_STEPS}
          />
        </Box>

        {runs.length > 0 ? (
          <Box borderTopWidth="1px" borderColor="border" px={4} py={2} flexShrink={0}>
            <Flex align="center" gap={3} overflowX="auto">
              <Text fontSize="xs" color="fg.muted" flexShrink={0}>
                Recent runs
              </Text>
              {runs.slice(0, 8).map((runRecord) => (
                <Flex key={runRecord.id} align="center" gap={1.5} flexShrink={0}>
                  <StatusBadge status={runRecord.status} />
                  <Text fontSize="xs" color="fg.muted">
                    {formatInstant(runRecord.startedAt, preferences)}
                  </Text>
                </Flex>
              ))}
            </Flex>
          </Box>
        ) : null}
      </Flex>

      {/*
        Properties float over the canvas rather than taking a third of the width from it.
        A fixed column left the graph squeezed on a laptop; a panel can be dragged aside,
        shrunk to its title bar, or closed outright, and the canvas keeps the room.
      */}
      {/*
        Not rendered until the position is measured. `defaultPosition` is read once when
        the panel's machine initialises, so mounting it before the viewport is known
        pins it to the fallback and every later measurement is ignored.
      */}
      {panelOrigin ? (
        <FloatingPanel.Root
          open={panelOpen}
          onOpenChange={(event) => setPanelOpen(event.open)}
          defaultSize={{ width: PANEL_WIDTH, height: PANEL_HEIGHT }}
          defaultPosition={panelOrigin}
        >
          <Portal>
            <FloatingPanel.Positioner>
              <FloatingPanel.Content borderWidth="1px" borderColor="border" shadow="lg">
                {/*
                The content is a flex column and the recipe gives the drag trigger
                `flex: 1`, so left alone it takes half the panel and centres the header
                in the middle of that space. It has to be pinned to its own height, and
                stretched, or the title floats.
              */}
                <FloatingPanel.DragTrigger flex="0 0 auto" alignItems="stretch">
                  <FloatingPanel.Header
                    borderBottomWidth="1px"
                    borderColor="border"
                    px={3}
                    py={2}
                    cursor="grab"
                  >
                    <FloatingPanel.Title fontSize="sm" fontWeight="semibold">
                      {selected ? STEP_LABELS[selected.type] : 'Trigger'}
                    </FloatingPanel.Title>
                    <FloatingPanel.Control>
                      {/*
                        Both stage triggers are rendered; the panel shows whichever
                        applies. Without the restore one, minimising is a trap — the
                        only control left would be Close.
                      */}
                      <FloatingPanel.StageTrigger stage="minimized" asChild>
                        <Button size="xs" variant="ghost" aria-label="Minimise">
                          <LuMinus />
                        </Button>
                      </FloatingPanel.StageTrigger>
                      <FloatingPanel.StageTrigger stage="default" asChild>
                        <Button size="xs" variant="ghost" aria-label="Restore">
                          <LuMaximize2 />
                        </Button>
                      </FloatingPanel.StageTrigger>
                      <FloatingPanel.CloseTrigger asChild>
                        <Button size="xs" variant="ghost" aria-label="Close">
                          <LuX />
                        </Button>
                      </FloatingPanel.CloseTrigger>
                    </FloatingPanel.Control>
                  </FloatingPanel.Header>
                </FloatingPanel.DragTrigger>

                <FloatingPanel.Body flex="1" minH={0} overflowY="auto" p={0}>
                  {selected ? (
                    <PropertiesPanel
                      step={selected}
                      context={context}
                      onChange={(changes) => patch(selected.id, changes)}
                      onDelete={() => drop(selected.id)}
                    />
                  ) : (
                    <TriggerProperties
                      workspaceKey={workspaceKey}
                      workflowKey={workflow.key}
                      triggers={triggers}
                      collections={collections}
                      canEdit={canEdit}
                    />
                  )}
                </FloatingPanel.Body>

                <FloatingPanel.ResizeTriggers />
              </FloatingPanel.Content>
            </FloatingPanel.Positioner>
          </Portal>
        </FloatingPanel.Root>
      ) : null}
    </Flex>
  );
}
