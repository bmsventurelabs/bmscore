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
import { LuCornerUpLeft, LuPlus, LuZap } from 'react-icons/lu';
import { MenuContent, MenuItem, MenuItemGroup, MenuRoot, MenuTrigger } from '@/components/ui/menu';
import {
  STEP_HINTS,
  STEP_LABELS,
  STEP_TYPES,
  type EdgeKey,
  type StepType,
  type WorkflowDefinition,
  type WorkflowStep,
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

function Shell({
  children,
  tone = 'default',
  selected,
  onClick,
  withTarget = true,
  withSource = true,
}: {
  children: React.ReactNode;
  tone?: 'default' | 'accent' | 'muted' | 'warning';
  selected?: boolean;
  onClick?: () => void;
  withTarget?: boolean;
  withSource?: boolean;
}) {
  const borderColor = selected
    ? 'fg'
    : tone === 'warning'
      ? 'border.error'
      : tone === 'accent'
        ? 'border.emphasized'
        : 'border';

  return (
    <>
      {withTarget ? <Handle type="target" position={Position.Top} style={HANDLE_STYLE} /> : null}
      <chakra.button
        type="button"
        onClick={onClick}
        cursor={onClick ? 'pointer' : 'default'}
        textAlign="left"
        width={`${NODE_WIDTH}px`}
        minH={`${NODE_HEIGHT}px`}
        borderWidth={selected ? '2px' : '1px'}
        borderColor={borderColor}
        borderRadius="l2"
        bg={tone === 'muted' ? 'bg.subtle' : 'bg.panel'}
        px={3}
        py={2.5}
        shadow={selected ? 'sm' : 'xs'}
        _hover={onClick ? { borderColor: selected ? 'fg' : 'border.emphasized' } : undefined}
        transition="border-color 0.12s, box-shadow 0.12s"
      >
        {children}
      </chakra.button>
      {withSource ? <Handle type="source" position={Position.Bottom} style={HANDLE_STYLE} /> : null}
    </>
  );
}

function TriggerNode() {
  const { selectedId, onSelect, triggerSummary, triggerCount } = useCanvas();
  return (
    <Shell
      tone={triggerCount === 0 ? 'warning' : 'accent'}
      selected={selectedId === null}
      onClick={() => onSelect(null)}
      withTarget={false}
    >
      <Flex align="center" gap={2}>
        <Icon asChild boxSize={3.5} color="fg.muted">
          <LuZap />
        </Icon>
        <Text fontSize="sm" fontWeight="medium" flex="1" truncate>
          Trigger
        </Text>
      </Flex>
      <Text fontSize="xs" color="fg.muted" truncate pt={0.5}>
        {triggerSummary}
      </Text>
    </Shell>
  );
}

function StepNode({ data }: NodeProps<Node<FlowNodeData>>) {
  const { selectedId, onSelect } = useCanvas();
  const step = data.step!;
  return (
    <Shell selected={selectedId === step.id} onClick={() => onSelect(step.id)}>
      <Flex align="center" gap={2} minW={0}>
        <Text fontSize="sm" fontWeight="medium" flex="1" truncate>
          {STEP_LABELS[step.type]}
        </Text>
        <Text fontSize="2xs" color="fg.subtle" fontFamily="mono">
          {step.id}
        </Text>
      </Flex>
      <Text fontSize="xs" color="fg.muted" truncate pt={0.5}>
        {summarise(step)}
      </Text>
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
        </Flex>
      </EdgeLabelRenderer>
    </>
  );
}

const EDGE_TYPES = { add: AddEdge };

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

export { TRIGGER_NODE_ID };
