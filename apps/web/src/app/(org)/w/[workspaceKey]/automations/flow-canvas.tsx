'use client';

import { createContext, useContext, useMemo } from 'react';
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  Position,
  ReactFlow,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Badge, Button, Flex, Icon, Stack, Text, chakra } from '@chakra-ui/react';
import {
  LuBot,
  LuCircleCheckBig,
  LuCornerUpLeft,
  LuGitBranch,
  LuPlus,
  LuTable2,
  LuTriangleAlert,
  LuZap,
} from 'react-icons/lu';
import { MenuContent, MenuItem, MenuItemGroup, MenuRoot, MenuTrigger } from '@/components/ui/menu';
import { workflowNode } from '@/theme/recipes';
import { describeStep, type StepNames } from '@/lib/workflow-summary';
import {
  STEP_CATEGORIES,
  STEP_CATEGORY_LABELS,
  STEP_CATEGORY_OF,
  STEP_HINTS,
  STEP_LABELS,
  stepTypesIn,
  type EdgeKey,
  type StepCategory,
  type StepType,
  type WorkflowDefinition,
} from '@/lib/workflow';
import {
  NODE_HEIGHT,
  NODE_WIDTH,
  TRIGGER_NODE_ID,
  layoutGraph,
  type FlowNodeData,
} from '@/lib/workflow-layout';

export interface AddTarget {
  parentId: string | null;
  edge: EdgeKey;
}

interface CanvasApi {
  selectedId: string | null;
  triggerSummary: string;
  triggerCount: number;
  /** Names for the keys a step holds, so a node reads as the workflow rather than as its
      storage format. See `lib/workflow-summary.ts`. */
  names: StepNames;
  canEdit: boolean;
  atStepLimit: boolean;
  onSelect: (id: string | null) => void;
  onAdd: (target: AddTarget, type: StepType) => void;
}

/**
 * Node and edge components are rendered by React Flow, which only hands them `data` —
 * so the callbacks and the selection travel by context rather than through every node's
 * payload. Keeping them out of `data` also stops the graph re-rendering every node each
 * time an unrelated handler identity changes.
 */
const CanvasContext = createContext<CanvasApi | null>(null);
const useCanvas = () => useContext(CanvasContext)!;

export function FlowCanvas(props: CanvasApi & { definition: WorkflowDefinition }) {
  const { definition, ...api } = props;

  const { nodes, edges } = useMemo(() => {
    const laid = layoutGraph(definition);
    return {
      nodes: laid.nodes.map((node): Node<FlowNodeData> => ({
        id: node.id,
        type: node.data.kind,
        position: node.position,
        data: node.data,
        draggable: false,
        selectable: node.data.kind === 'step',
      })),
      edges: laid.edges.map((edge): Edge => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'add',
        data: {
          label: edge.label,
          parentId: edge.parentId,
          parentEdge: edge.parentEdge,
        },
      })),
    };
  }, [definition]);

  return (
    <CanvasContext.Provider value={api}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        /*
          The graph is derived from the definition, not dragged into shape, so nothing
          here moves or connects by hand. Positions come from `layoutGraph`.
        */
        nodesDraggable={false}
        nodesConnectable={false}
        edgesFocusable={false}
        panOnScroll
        fitView
        fitViewOptions={{ padding: 0.25, maxZoom: 1 }}
        minZoom={0.3}
        maxZoom={1.5}
        /* MIT-licensed; the attribution is hidden deliberately. */
        proOptions={{ hideAttribution: true }}
        onPaneClick={() => api.onSelect(null)}
        style={{ background: 'var(--chakra-colors-bg-subtle)' }}
      >
        <Background gap={18} size={1} color="var(--chakra-colors-border)" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
    </CanvasContext.Provider>
  );
}

// --- nodes -----------------------------------------------------------------

const HANDLE_STYLE = { opacity: 0, pointerEvents: 'none' as const };

/**
 * The card React Flow draws for a node.
 *
 * Styling comes from the `workflowNode` recipe rather than from props here, so the
 * category tones are one decision in the design system instead of a colour literal on a
 * canvas. The tone is an accent along the top edge and the icon — never a fill: eight
 * saturated cards on one graph is a colour chart, not a workflow.
 */
const NodeShell = chakra('button', workflowNode);

/** One glyph per category, so a node is identifiable before its text is readable. */
const CATEGORY_ICONS: Record<StepCategory | 'trigger', typeof LuZap> = {
  trigger: LuZap,
  data: LuTable2,
  ai: LuBot,
  logic: LuGitBranch,
  people: LuCircleCheckBig,
};

function Shell({
  children,
  tone,
  selected,
  invalid,
  onClick,
  withTarget = true,
  withSource = true,
}: {
  children: React.ReactNode;
  tone: StepCategory | 'trigger';
  selected?: boolean;
  invalid?: boolean;
  onClick?: () => void;
  withTarget?: boolean;
  withSource?: boolean;
}) {
  return (
    <>
      {withTarget ? <Handle type="target" position={Position.Top} style={HANDLE_STYLE} /> : null}
      <NodeShell
        type="button"
        tone={tone}
        onClick={onClick}
        cursor={onClick ? 'pointer' : 'default'}
        width={`${NODE_WIDTH}px`}
        minH={`${NODE_HEIGHT}px`}
        data-selected={selected ? '' : undefined}
        data-invalid={invalid ? '' : undefined}
      >
        {children}
      </NodeShell>
      {withSource ? <Handle type="source" position={Position.Bottom} style={HANDLE_STYLE} /> : null}
    </>
  );
}

/**
 * The three registers a node reads in.
 *
 * Category first and smallest — it is what you scan, not what you read. Then the action
 * in the product's own words, then the subject it acts on. A step that is not finished
 * replaces the subject with what it still needs, in the error colour, because an
 * unconfigured node is the one thing on a canvas that has to find your eye.
 */
function NodeBody({
  category,
  action,
  subject,
  missing,
}: {
  category: StepCategory | 'trigger';
  action: string;
  subject: string | null;
  missing: string | null;
}) {
  const Glyph = CATEGORY_ICONS[category];
  return (
    <>
      <Flex align="center" gap={1.5} minW={0}>
        <Icon as={Glyph} boxSize={3} color="var(--node-accent)" flexShrink={0} />
        <Text
          fontSize="2xs"
          fontWeight="bold"
          letterSpacing="wider"
          textTransform="uppercase"
          color="fg.subtle"
          truncate
        >
          {category === 'trigger' ? 'Trigger' : STEP_CATEGORY_LABELS[category]}
        </Text>
      </Flex>

      <Text fontSize="sm" fontWeight="medium" truncate>
        {action}
      </Text>

      {missing ? (
        <Flex align="center" gap={1} minW={0}>
          <Icon asChild boxSize={3} color="status.error" flexShrink={0}>
            <LuTriangleAlert />
          </Icon>
          <Text fontSize="xs" color="status.error" truncate>
            {missing}
          </Text>
        </Flex>
      ) : subject ? (
        <Text fontSize="xs" color="fg.muted" truncate>
          {subject}
        </Text>
      ) : null}
    </>
  );
}

function TriggerNode() {
  const { selectedId, onSelect, triggerSummary, triggerCount } = useCanvas();
  return (
    <Shell
      tone="trigger"
      invalid={triggerCount === 0}
      selected={selectedId === null}
      onClick={() => onSelect(null)}
      withTarget={false}
    >
      <NodeBody
        category="trigger"
        action="What starts this"
        subject={triggerCount === 0 ? null : triggerSummary}
        missing={triggerCount === 0 ? 'No trigger yet' : null}
      />
    </Shell>
  );
}

function StepNode({ data }: NodeProps<Node<FlowNodeData>>) {
  const { selectedId, onSelect, names } = useCanvas();
  const step = data.step!;
  const described = describeStep(step, names);
  return (
    <Shell
      tone={described.category}
      selected={selectedId === step.id}
      invalid={Boolean(described.missing)}
      onClick={() => onSelect(step.id)}
    >
      <NodeBody {...described} />
    </Shell>
  );
}

/** The terminus of a path. Carries no controls — the `+` lives on the edge above it. */
function EndNode() {
  return (
    <>
      <Handle type="target" position={Position.Top} style={HANDLE_STYLE} />
      <Flex
        width={`${NODE_WIDTH}px`}
        justify="center"
        align="center"
        minH="1.75rem"
        borderWidth="1px"
        borderStyle="dashed"
        borderColor="border"
        borderRadius="l2"
        bg="transparent"
      >
        <Text fontSize="xs" color="fg.subtle">
          Ends
        </Text>
      </Flex>
    </>
  );
}

/** A path that loops back to a step drawn elsewhere, rather than a second copy of it. */
function JumpNode({ data }: NodeProps<Node<FlowNodeData>>) {
  const { onSelect } = useCanvas();
  return (
    <>
      <Handle type="target" position={Position.Top} style={HANDLE_STYLE} />
      <Button size="xs" variant="outline" onClick={() => onSelect(data.targetId!)}>
        <LuCornerUpLeft /> back to {data.targetId}
      </Button>
    </>
  );
}

const NODE_TYPES = {
  trigger: TriggerNode,
  step: StepNode,
  end: EndNode,
  jump: JumpNode,
};

// --- edges -----------------------------------------------------------------

/**
 * An edge with an add control on it.
 *
 * Every edge carries one, so a step can be inserted anywhere: ahead of the first step,
 * between any two, or onto a branch that has nothing on it yet. `insertOnEdge` keeps
 * whatever the edge already pointed at, so inserting splices rather than truncates.
 */
function AddEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps) {
  const { canEdit, atStepLimit, onAdd } = useCanvas();
  const [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    borderRadius: 12,
  });

  const label = data?.label as string | undefined;
  const parentId = (data?.parentId ?? null) as string | null;
  const parentEdge = (data?.parentEdge ?? 'next') as EdgeKey;

  return (
    <>
      <BaseEdge id={id} path={path} style={{ stroke: 'var(--chakra-colors-border-emphasized)' }} />
      <EdgeLabelRenderer>
        <Flex
          direction="column"
          align="center"
          gap={1}
          position="absolute"
          transform={`translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`}
          // Everything in this layer is non-interactive by default in React Flow.
          pointerEvents="all"
          className="nodrag nopan"
        >
          {label ? (
            <Badge size="sm" variant="solid" bg="bg.panel" color="fg.muted" borderWidth="1px">
              {label}
            </Badge>
          ) : null}
          <MenuRoot
            onSelect={(event) => onAdd({ parentId, edge: parentEdge }, event.value as StepType)}
          >
            <MenuTrigger asChild>
              <Button
                size="xs"
                variant="outline"
                bg="bg.panel"
                borderRadius="full"
                minW="1.5rem"
                height="1.5rem"
                px={0}
                aria-label={label ? `Add a step on ${label}` : 'Add a step here'}
                disabled={!canEdit || atStepLimit}
              >
                <LuPlus />
              </Button>
            </MenuTrigger>
            <MenuContent minW="18rem">
              {/*
                Grouped by category, not one flat list of eight.

                A dropdown on purpose — dragging from a step library was considered and
                declined: the `+` is *on the edge you are inserting into*, so the menu
                already knows where the step goes and there is nothing to aim at. A
                library would move that decision to a drag whose drop target is the thing
                the `+` was already standing for.

                `stepTypesIn` is the same mapping the node accents use, so a step cannot
                be filed under one heading and drawn in another category's colour.
              */}
              {STEP_CATEGORIES.map((category) => (
                <MenuItemGroup key={category} title={STEP_CATEGORY_LABELS[category]}>
                  {stepTypesIn(category).map((type) => (
                    <MenuItem key={type} value={type}>
                      <Flex align="center" gap={2.5} minW={0}>
                        <Icon
                          as={CATEGORY_ICONS[STEP_CATEGORY_OF[type]]}
                          boxSize={3.5}
                          color="fg.muted"
                          flexShrink={0}
                        />
                        <Stack gap={0} minW={0}>
                          <Text fontSize="sm">{STEP_LABELS[type]}</Text>
                          <Text fontSize="xs" color="fg.muted">
                            {STEP_HINTS[type]}
                          </Text>
                        </Stack>
                      </Flex>
                    </MenuItem>
                  ))}
                </MenuItemGroup>
              ))}
            </MenuContent>
          </MenuRoot>
        </Flex>
      </EdgeLabelRenderer>
    </>
  );
}

const EDGE_TYPES = { add: AddEdge };

export { TRIGGER_NODE_ID };
