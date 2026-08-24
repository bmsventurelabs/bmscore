/**
 * WorkflowCompiler (plan.md §33, lines 1368-1412).
 *
 *     stored definition → Zod validation → resolve registered nodes
 *                       → build LangGraph StateGraph → compile
 *
 * Built on `StateGraph` rather than `createAgent`. `createAgent` — which `AgentFactory`
 * uses — is a model-and-tools harness, and most workflow steps are not model calls at
 * all: `record.find` is a query, `condition` is a comparison, `wait.record` is a pause.
 * A workflow needs a general graph of typed nodes, which is exactly what `StateGraph` is.
 *
 * Two step types become edges rather than plain nodes. `condition` routes on its own
 * result, and `approval.request` routes on the decision a human gave it. Everything else
 * is a node with one outgoing edge.
 */
import { END, START, StateGraph } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import { startStepId, type WorkflowDefinition, type WorkflowStep } from './definition.js';
import { buildNode, type WorkflowNodeContext } from './node-registry.js';
import { WorkflowState, type WorkflowStateType } from './state.js';
import type { ApprovalDecision } from './types.js';

export interface CompileOptions {
  definition: WorkflowDefinition;
  context: WorkflowNodeContext;
  checkpointer: BaseCheckpointSaver;
}

/**
 * Builds the runnable graph for one definition.
 *
 * Compiled per run rather than cached: the node context carries the tenant runtime and
 * the run id, so a cached graph would be a graph bound to somebody else's tenant. That
 * is the kind of cache that leaks across the isolation boundary plan.md §54 exists to
 * protect, and compilation is cheap enough that there is nothing to trade away.
 */
export function compileWorkflow(options: CompileOptions) {
  const { definition, context, checkpointer } = options;
  const byId = new Map(definition.steps.map((step) => [step.id, step]));

  // `as never` throughout: StateGraph's builder types narrow to the exact set of node
  // names added so far, which a loop cannot express. The names are validated against the
  // definition's own step ids above, so nothing unchecked reaches the graph.
  const graph = new StateGraph(WorkflowState);

  for (const step of definition.steps) {
    graph.addNode(step.id, buildNode(step, context) as never);
  }

  graph.addEdge(START, startStepId(definition) as never);

  for (const step of definition.steps) {
    switch (step.type) {
      case 'condition': {
        const whenTrue = target(step.if_true);
        const whenFalse = target(step.if_false);
        graph.addConditionalEdges(
          step.id as never,
          ((state: WorkflowStateType) => {
            const result = state.results[step.id] as { matched?: boolean } | undefined;
            return result?.matched ? whenTrue : whenFalse;
          }) as never,
          uniqueTargets([whenTrue, whenFalse]) as never,
        );
        break;
      }

      case 'approval.request': {
        const approved = target(step.on_approved ?? step.next);
        const rejected = target(step.on_rejected);
        graph.addConditionalEdges(
          step.id as never,
          ((state: WorkflowStateType) => {
            const decision = state.results[step.id] as ApprovalDecision | undefined;
            return decision?.status === 'rejected' ? rejected : approved;
          }) as never,
          uniqueTargets([approved, rejected]) as never,
        );
        break;
      }

      default:
        graph.addEdge(step.id as never, target(step.next) as never);
    }
  }

  // Every named target was checked by WorkflowDefinitionSchema, so this is belt and
  // braces — but a definition stored by an older build could name a step this one
  // dropped, and failing here names the step instead of failing inside LangGraph.
  for (const step of definition.steps) {
    for (const named of namedTargets(step)) {
      if (named && !byId.has(named)) {
        throw new Error(`Step "${step.id}" points at unknown step "${named}".`);
      }
    }
  }

  return graph.compile({ checkpointer });
}

function target(next: string | null | undefined): string {
  return next ?? END;
}

/** LangGraph wants the distinct set of possible destinations. */
function uniqueTargets(targets: readonly string[]): string[] {
  return [...new Set(targets)];
}

function namedTargets(step: WorkflowStep): (string | null | undefined)[] {
  const targets: (string | null | undefined)[] = [step.next];
  if (step.type === 'condition') targets.push(step.if_true, step.if_false);
  if (step.type === 'approval.request') targets.push(step.on_approved, step.on_rejected);
  return targets;
}
