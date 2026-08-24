/**
 * The graph's state channels.
 *
 * Deliberately small. Everything durable about a run lives in `core.workflow_runs`,
 * `core.approvals` and `core.workflow_waits`; the channels carry only what one step
 * needs to hand the next. Keeping business state out of the checkpoint means a run can
 * be inspected with SQL, which is what the Run Detail screen and any operator debugging
 * a stuck workflow actually have to hand.
 */
import { Annotation } from '@langchain/langgraph';
import type { WorkflowTriggerPayload } from './types.js';

export const WorkflowState = Annotation.Root({
  /** Set once when the run starts; every step can read it as `trigger.*`. */
  trigger: Annotation<WorkflowTriggerPayload>({
    reducer: (previous, next) => next ?? previous,
    default: () => ({ type: 'manual' }),
  }),

  /** Each finished step's output, keyed by step id. Merged, never replaced. */
  results: Annotation<Record<string, unknown>>({
    reducer: (previous, next) => ({ ...previous, ...next }),
    default: () => ({}),
  }),

  /**
   * Steps that have completed, in order.
   *
   * A step that is resumed after an interrupt reruns from its beginning, so it can
   * append its id twice. Deduplicated in the reducer rather than at the read site, so
   * the Run Detail screen does not have to know that.
   */
  completed: Annotation<string[]>({
    reducer: (previous, next) => [...new Set([...previous, ...next])],
    default: () => [],
  }),
});

export type WorkflowStateType = typeof WorkflowState.State;
