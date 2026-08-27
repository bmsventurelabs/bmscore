/**
 * Positions for the automation graph.
 *
 * React Flow places nodes by absolute coordinates, so something has to decide where
 * they go. The definition is a tree once `buildCanvas` has walked it — a linear run of
 * steps, and branching steps whose edges each own a sub-chain — so the layout is a
 * two-pass tree walk rather than a general graph algorithm: measure each subtree's
 * width, then hand out x from that. No extra layout dependency, and it stays
 * deterministic, which matters because the canvas re-renders on every keystroke in the
 * properties panel.
 */
import { type CanvasRow, type EdgeKey, type WorkflowStep, buildCanvas } from './workflow';
import type { WorkflowDefinition } from './workflow';

export const NODE_WIDTH = 236;
export const NODE_HEIGHT = 68;
/** Vertical distance between one node's top and the next one's. */
const ROW_GAP = 116;
/** Horizontal gap between two branch subtrees. */
const BRANCH_GAP = 40;

export type FlowNodeKind = 'trigger' | 'step' | 'end' | 'jump';

export interface FlowNodeData extends Record<string, unknown> {
  kind: FlowNodeKind;
  step?: WorkflowStep;
  label?: string;
  /** For an `end` node: the edge a new step would attach to. */
  parentId?: string | null;
  parentEdge?: EdgeKey;
  targetId?: string;
}

export interface PositionedNode {
  id: string;
  position: { x: number; y: number };
  data: FlowNodeData;
}

export interface PositionedEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  /** Where a step inserted on this edge would attach. */
  parentId: string | null;
  parentEdge: EdgeKey;
}

interface Measured {
  width: number;
}

/** How wide a chain's whole subtree is, so siblings can be placed without overlapping. */
function measure(rows: CanvasRow[]): Measured {
  let width = NODE_WIDTH;

  for (const row of rows) {
    if (row.edges.length <= 1) continue;
    let branchWidth = 0;
    row.edges.forEach((edge, index) => {
      const child = edge.chain && edge.chain.length > 0 ? measure(edge.chain).width : NODE_WIDTH;
      branchWidth += child + (index > 0 ? BRANCH_GAP : 0);
    });
    width = Math.max(width, branchWidth);
  }

  return { width };
}

interface Emit {
  nodes: PositionedNode[];
  edges: PositionedEdge[];
  /** y of the row after this chain, so a caller can continue below it. */
  bottom: number;
}

function emit(
  rows: CanvasRow[],
  centreX: number,
  top: number,
  parent: { id: string; edge: EdgeKey } | null,
): Emit {
  const nodes: PositionedNode[] = [];
  const edges: PositionedEdge[] = [];
  let y = top;
  let incoming = parent;
  let bottom = top;

  for (const row of rows) {
    const id = row.step.id;
    nodes.push({
      id,
      position: { x: centreX - NODE_WIDTH / 2, y },
      data: { kind: 'step', step: row.step },
    });

    if (incoming) {
      edges.push({
        id: `${incoming.id}:${incoming.edge}->${id}`,
        source: incoming.id,
        target: id,
        parentId: incoming.id,
        parentEdge: incoming.edge,
      });
    }

    bottom = y + NODE_HEIGHT;

    if (row.edges.length > 1) {
      // Branching: lay each edge's subtree out side by side, centred under the parent.
      const childTop = y + ROW_GAP;
      const widths = row.edges.map((edge) =>
        edge.chain && edge.chain.length > 0 ? measure(edge.chain).width : NODE_WIDTH,
      );
      const total = widths.reduce((sum, w) => sum + w, 0) + BRANCH_GAP * (widths.length - 1);
      let cursor = centreX - total / 2;

      row.edges.forEach((edge, index) => {
        const width = widths[index]!;
        const childCentre = cursor + width / 2;
        cursor += width + BRANCH_GAP;

        if (edge.isJump && edge.targetId) {
          const jumpId = `jump:${id}:${edge.key}`;
          nodes.push({
            id: jumpId,
            position: { x: childCentre - NODE_WIDTH / 2, y: childTop },
            data: { kind: 'jump', targetId: edge.targetId, label: edge.label ?? undefined },
          });
          edges.push({
            id: `${id}:${edge.key}->${jumpId}`,
            source: id,
            target: jumpId,
            label: edge.label ?? undefined,
            parentId: id,
            parentEdge: edge.key,
          });
          bottom = Math.max(bottom, childTop + NODE_HEIGHT);
          return;
        }

        if (edge.chain && edge.chain.length > 0) {
          const child = emit(edge.chain, childCentre, childTop, { id, edge: edge.key });
          nodes.push(...child.nodes);
          edges.push(
            ...child.edges.map((childEdge) =>
              childEdge.source === id
                ? { ...childEdge, label: edge.label ?? undefined }
                : childEdge,
            ),
          );
          bottom = Math.max(bottom, child.bottom);
          return;
        }

        // An edge with nothing on it still needs a terminus, so there is somewhere to
        // hang the "add a step" control and something to say the path ends here.
        const endId = `end:${id}:${edge.key}`;
        nodes.push({
          id: endId,
          position: { x: childCentre - NODE_WIDTH / 2, y: childTop },
          data: { kind: 'end', parentId: id, parentEdge: edge.key, label: edge.label ?? undefined },
        });
        edges.push({
          id: `${id}:${edge.key}->${endId}`,
          source: id,
          target: endId,
          label: edge.label ?? undefined,
          parentId: id,
          parentEdge: edge.key,
        });
        bottom = Math.max(bottom, childTop + NODE_HEIGHT);
      });

      return { nodes, edges, bottom };
    }

    const only = row.edges[0];
    if (only?.isJump && only.targetId) {
      const jumpId = `jump:${id}:${only.key}`;
      nodes.push({
        id: jumpId,
        position: { x: centreX - NODE_WIDTH / 2, y: y + ROW_GAP },
        data: { kind: 'jump', targetId: only.targetId },
      });
      edges.push({
        id: `${id}:${only.key}->${jumpId}`,
        source: id,
        target: jumpId,
        parentId: id,
        parentEdge: only.key,
      });
      bottom = y + ROW_GAP + NODE_HEIGHT;
      return { nodes, edges, bottom };
    }

    incoming = { id, edge: only?.key ?? 'next' };
    y += ROW_GAP;
  }

  // The chain ran out: cap it so the last step has an edge to add onto.
  if (incoming) {
    const endId = `end:${incoming.id}:${incoming.edge}`;
    nodes.push({
      id: endId,
      position: { x: centreX - NODE_WIDTH / 2, y },
      data: { kind: 'end', parentId: incoming.id, parentEdge: incoming.edge },
    });
    edges.push({
      id: `${incoming.id}:${incoming.edge}->${endId}`,
      source: incoming.id,
      target: endId,
      parentId: incoming.id,
      parentEdge: incoming.edge,
    });
    bottom = y + NODE_HEIGHT;
  }

  return { nodes, edges, bottom };
}

export const TRIGGER_NODE_ID = '__trigger__';

/**
 * The whole graph: the trigger, the chain beneath it, and anything unreachable.
 *
 * Unreachable steps are placed in a column off to the right rather than dropped. They
 * are legal and they run if something reaches them, and a step the author cannot see is
 * worse than one plainly labelled as stranded.
 */
export function layoutGraph(definition: WorkflowDefinition): {
  nodes: PositionedNode[];
  edges: PositionedEdge[];
} {
  const { chain, orphans } = buildCanvas(definition);
  const centreX = 0;

  const nodes: PositionedNode[] = [
    {
      id: TRIGGER_NODE_ID,
      position: { x: centreX - NODE_WIDTH / 2, y: 0 },
      data: { kind: 'trigger' },
    },
  ];
  const edges: PositionedEdge[] = [];

  const body = emit(chain, centreX, ROW_GAP, { id: TRIGGER_NODE_ID, edge: 'next' });
  nodes.push(...body.nodes);
  edges.push(...body.edges);

  if (chain.length === 0) {
    // Nothing yet: the trigger still needs a terminus so the first step can be added.
    const endId = 'end:__trigger__:next';
    nodes.push({
      id: endId,
      position: { x: centreX - NODE_WIDTH / 2, y: ROW_GAP },
      data: { kind: 'end', parentId: null, parentEdge: 'next' },
    });
    edges.push({
      id: `${TRIGGER_NODE_ID}:next->${endId}`,
      source: TRIGGER_NODE_ID,
      target: endId,
      parentId: null,
      parentEdge: 'next',
    });
  }

  const measured = measure(chain);
  let orphanY = 0;
  for (const step of orphans) {
    nodes.push({
      id: step.id,
      position: { x: centreX + measured.width / 2 + 120, y: orphanY },
      data: { kind: 'step', step },
    });
    orphanY += ROW_GAP;
  }

  return { nodes, edges };
}
