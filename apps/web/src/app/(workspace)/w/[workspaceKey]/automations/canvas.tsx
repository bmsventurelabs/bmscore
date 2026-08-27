'use client';

import { Badge, Box, Button, Flex, Icon, Stack, Text, chakra } from '@chakra-ui/react';
import { LuCornerDownRight, LuPlus, LuZap } from 'react-icons/lu';
import { MenuContent, MenuItem, MenuItemGroup, MenuRoot, MenuTrigger } from '@/components/ui/menu';
import {
  STEP_HINTS,
  STEP_LABELS,
  STEP_TYPES,
  type CanvasRow,
  type EdgeKey,
  type StepType,
  type WorkflowStep,
} from '@/lib/workflow';

export interface AddTarget {
  parentId: string | null;
  edge: EdgeKey;
}

interface CanvasProps {
  chain: CanvasRow[];
  orphans: WorkflowStep[];
  triggerSummary: string;
  triggerCount: number;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onAdd: (target: AddTarget, type: StepType) => void;
  canEdit: boolean;
  atStepLimit: boolean;
}

/**
 * The automation, drawn as a chain.
 *
 * The trigger is always the first node and is not part of the definition — it stands for
 * the workflow's trigger rows, which live in their own table. That is why it cannot be
 * deleted or moved: it is not a step, it is the way in.
 */
export function Canvas({
  chain,
  orphans,
  triggerSummary,
  triggerCount,
  selectedId,
  onSelect,
  onAdd,
  canEdit,
  atStepLimit,
}: CanvasProps) {
  const firstStepId = chain[0]?.step.id ?? null;

  return (
    <Stack align="center" gap={0} py={8} px={6} minW="min-content">
      <NodeCard
        title="Trigger"
        subtitle={triggerSummary}
        icon={<LuZap />}
        tone={triggerCount === 0 ? 'warning' : 'accent'}
        selected={selectedId === null}
        onClick={() => onSelect(null)}
      />

      <Connector />
      <AddButton
        disabled={!canEdit || atStepLimit}
        onPick={(type) => onAdd({ parentId: null, edge: 'next' }, type)}
        title={firstStepId ? 'Insert a first step' : 'Add the first step'}
      />

      {chain.length === 0 ? (
        <>
          <Connector />
          <EndCap label="Nothing happens yet" />
        </>
      ) : (
        <Chain
          rows={chain}
          selectedId={selectedId}
          onSelect={onSelect}
          onAdd={onAdd}
          canEdit={canEdit}
          atStepLimit={atStepLimit}
        />
      )}

      {orphans.length > 0 ? (
        <Box pt={10} width="full" maxW="26rem">
          <Text fontSize="xs" fontWeight="semibold" color="fg.muted" pb={2}>
            Not reachable from the trigger
          </Text>
          <Stack gap={2}>
            {orphans.map((step) => (
              <NodeCard
                key={step.id}
                title={STEP_LABELS[step.type]}
                subtitle={step.id}
                tone="muted"
                selected={selectedId === step.id}
                onClick={() => onSelect(step.id)}
              />
            ))}
          </Stack>
        </Box>
      ) : null}
    </Stack>
  );
}

function Chain({
  rows,
  selectedId,
  onSelect,
  onAdd,
  canEdit,
  atStepLimit,
}: {
  rows: CanvasRow[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onAdd: (target: AddTarget, type: StepType) => void;
  canEdit: boolean;
  atStepLimit: boolean;
}) {
  return (
    <>
      {rows.map((row) => {
        const branching = row.edges.length > 1;

        return (
          <Stack key={row.step.id} align="center" gap={0}>
            <Connector />
            <NodeCard
              title={STEP_LABELS[row.step.type]}
              subtitle={summarise(row.step)}
              badge={row.step.id}
              selected={selectedId === row.step.id}
              onClick={() => onSelect(row.step.id)}
            />

            {branching ? (
              <Flex align="flex-start" gap={5} pt={2}>
                {row.edges.map((edge) => (
                  <Stack key={edge.key} align="center" gap={0} minW="13.5rem">
                    <Connector />
                    <Badge size="sm" variant="subtle">
                      {edge.label}
                    </Badge>
                    <Connector />
                    <AddButton
                      disabled={!canEdit || atStepLimit}
                      onPick={(type) => onAdd({ parentId: row.step.id, edge: edge.key }, type)}
                      title={`Add a step on "${edge.label}"`}
                    />
                    {edge.isJump && edge.targetId ? (
                      <>
                        <Connector />
                        <JumpCap
                          targetId={edge.targetId}
                          onClick={() => onSelect(edge.targetId!)}
                        />
                      </>
                    ) : edge.chain && edge.chain.length > 0 ? (
                      <Chain
                        rows={edge.chain}
                        selectedId={selectedId}
                        onSelect={onSelect}
                        onAdd={onAdd}
                        canEdit={canEdit}
                        atStepLimit={atStepLimit}
                      />
                    ) : (
                      <>
                        <Connector />
                        <EndCap label="Ends" />
                      </>
                    )}
                  </Stack>
                ))}
              </Flex>
            ) : (
              <>
                <Connector />
                <AddButton
                  disabled={!canEdit || atStepLimit}
                  onPick={(type) => onAdd({ parentId: row.step.id, edge: 'next' }, type)}
                  title="Insert a step here"
                />
                {row.edges[0]?.isJump && row.edges[0].targetId ? (
                  <>
                    <Connector />
                    <JumpCap
                      targetId={row.edges[0].targetId}
                      onClick={() => onSelect(row.edges[0]!.targetId!)}
                    />
                  </>
                ) : row.edges[0]?.targetId ? null : (
                  <>
                    <Connector />
                    <EndCap label="Ends" />
                  </>
                )}
              </>
            )}
          </Stack>
        );
      })}
    </>
  );
}

function Connector() {
  return <Box width="1px" height="1.25rem" bg="border.emphasized" flexShrink={0} />;
}

function NodeCard({
  title,
  subtitle,
  badge,
  icon,
  tone = 'default',
  selected,
  onClick,
}: {
  title: string;
  subtitle?: string;
  badge?: string;
  icon?: React.ReactNode;
  tone?: 'default' | 'accent' | 'muted' | 'warning';
  selected?: boolean;
  onClick: () => void;
}) {
  const borderColor = selected
    ? 'fg'
    : tone === 'warning'
      ? 'border.error'
      : tone === 'accent'
        ? 'border.emphasized'
        : 'border';

  return (
    <chakra.button
      type="button"
      onClick={onClick}
      textAlign="left"
      width="13.5rem"
      borderWidth={selected ? '2px' : '1px'}
      borderColor={borderColor}
      borderRadius="l2"
      bg={tone === 'muted' ? 'bg.subtle' : 'bg.panel'}
      px={3}
      py={2.5}
      shadow={selected ? 'xs' : undefined}
      _hover={{ borderColor: selected ? 'fg' : 'border.emphasized' }}
      transition="border-color 0.12s"
    >
      <Flex align="center" gap={2} minW={0}>
        {icon ? (
          <Icon asChild boxSize={3.5} color="fg.muted">
            {icon}
          </Icon>
        ) : null}
        <Text fontSize="sm" fontWeight="medium" truncate flex="1">
          {title}
        </Text>
        {badge ? (
          <Text fontSize="2xs" color="fg.subtle" fontFamily="mono">
            {badge}
          </Text>
        ) : null}
      </Flex>
      {subtitle ? (
        <Text fontSize="xs" color="fg.muted" truncate pt={0.5}>
          {subtitle}
        </Text>
      ) : null}
    </chakra.button>
  );
}

function EndCap({ label }: { label: string }) {
  return (
    <Text fontSize="xs" color="fg.subtle" px={2}>
      {label}
    </Text>
  );
}

/** A path that loops back to a step already drawn above, rather than a second copy of it. */
function JumpCap({ targetId, onClick }: { targetId: string; onClick: () => void }) {
  return (
    <Button size="xs" variant="ghost" color="fg.muted" onClick={onClick}>
      <LuCornerDownRight /> back to {targetId}
    </Button>
  );
}

function AddButton({
  onPick,
  disabled,
  title,
}: {
  onPick: (type: StepType) => void;
  disabled: boolean;
  title: string;
}) {
  return (
    <MenuRoot onSelect={(event) => onPick(event.value as StepType)}>
      <MenuTrigger asChild>
        <Button
          size="xs"
          variant="outline"
          borderRadius="full"
          aria-label={title}
          title={title}
          disabled={disabled}
          minW="1.75rem"
          px={0}
        >
          <LuPlus />
        </Button>
      </MenuTrigger>
      <MenuContent minW="17rem">
        <MenuItemGroup title="Add a step">
          {STEP_TYPES.map((type) => (
            <MenuItem key={type} value={type}>
              <Stack gap={0}>
                <Text fontSize="sm">{STEP_LABELS[type]}</Text>
                <Text fontSize="xs" color="fg.muted">
                  {STEP_HINTS[type]}
                </Text>
              </Stack>
            </MenuItem>
          ))}
        </MenuItemGroup>
      </MenuContent>
    </MenuRoot>
  );
}

/** A one-line description of what a step is configured to do, for the node card. */
function summarise(step: WorkflowStep): string {
  switch (step.type) {
    case 'record.find':
      return step.collection ? `in ${step.collection}` : 'no table chosen';
    case 'record.create':
    case 'record.update':
      return step.collection ? step.collection : 'no table chosen';
    case 'agent.run':
      return step.agent_key ? step.agent_key : 'no agent chosen';
    case 'condition':
      return step.when.op;
    case 'approval.request':
      return typeof step.title === 'string' && step.title ? step.title : 'needs a title';
    case 'wait.record':
      return step.field ? `until ${step.field}` : 'no field chosen';
    case 'workflow.start':
      return step.workflow_key ? step.workflow_key : 'no automation chosen';
  }
}
