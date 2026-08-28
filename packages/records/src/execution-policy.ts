/**
 * `TenantExecutionPolicy` — plan.md §38, carried unimplemented from Phase 3 through
 * every phase since, and the reason quota bars have had nothing true to display.
 *
 * ## What it is for, precisely
 *
 * §38 states the problem in one line: *"Database noisy neighbours are removed by siloed
 * Aurora. Shared worker capacity still requires fairness."* Each tenant already has its
 * own database, so nobody can starve anybody else's queries. What is shared is the
 * **worker fleet and the API tasks**, and one tenant starting five hundred agent runs
 * takes that capacity from everybody.
 *
 * `decisions.md` §5 is explicit that the workspace cap did not discharge this: *"a
 * create-time cap does not discharge it: the gap that matters is one tenant monopolising
 * the worker fleet, and counting rows before an INSERT says nothing about that."* So this
 * counts what is **running**, not what has been created.
 *
 * ## Why there is no distributed semaphore, and why that is not a compromise
 *
 * §38 permits skipping "strict globally distributed tenant semaphores" unless load
 * testing demands them. It turns out none is needed, and the reason is structural rather
 * than a concession:
 *
 *   **Every one of a tenant's runs is recorded in that tenant's own database.** An agent
 *   run inserts into `core.agent_runs`; a workflow run inserts into `core.workflow_runs`.
 *   Both live in the one database that tenant has. So the count and the insert can happen
 *   inside a single transaction holding a `pg_advisory_xact_lock`, and that is a *strict*
 *   limit for that tenant — not an approximation — however many API tasks and workers are
 *   running.
 *
 * A Redis semaphore would coordinate across processes that already share a stricter
 * coordination point. §4 excludes Redis "unless an actual measured requirement justifies
 * it", and this is the requirement that would have justified it if the runs lived
 * anywhere else.
 *
 * Same technique, same reasoning and the same lock discipline as the workspace limit in
 * `createWorkspace`: transaction-scoped, so it is released on COMMIT or ROLLBACK and
 * there is nothing to leak.
 *
 * ## What it deliberately does not do
 *
 * It does not queue. A caller over the limit is **refused**, with the numbers, so a UI
 * can say "you have five agent runs going; wait for one to finish or upgrade". Holding
 * the request open until capacity frees would turn a fast refusal into an HTTP timeout
 * and would hold an API task hostage to the very contention the limit exists to prevent.
 */
import type { PoolClient } from 'pg';
import { PlanLimitExceededError } from '@bmscore/shared';

/** What the policy needs to know about a tenant. Deliberately not the whole runtime. */
export interface ExecutionLimits {
  concurrentAgentRuns: number;
  concurrentWorkflowRuns: number;
}

export type ExecutionResource = 'agent runs' | 'workflow runs';

/**
 * Advisory-lock keys.
 *
 * Named constants rather than inline `hashtext` calls so the two resources cannot
 * accidentally share a key — which would serialise agent runs behind workflow runs for
 * no reason — and so a third resource has an obvious place to be added.
 */
const LOCK_KEYS = {
  'agent runs': 'core.agent_runs.concurrency',
  'workflow runs': 'core.workflow_runs.concurrency',
} as const;

const COUNT_SQL = {
  'agent runs': `SELECT count(*)::text AS count FROM core.agent_runs WHERE status = 'running'`,
  // `waiting` is deliberately excluded. A run parked on an approval or a record wait
  // holds no worker — that is the entire point of checkpointing it — so counting it
  // would let a tenant with three long-running approvals be told they are at capacity
  // while using none.
  'workflow runs': `SELECT count(*)::text AS count FROM core.workflow_runs WHERE status = 'running'`,
} as const;

/**
 * Refuses to start when the tenant is already at its limit.
 *
 * **Must be called inside the same transaction as the INSERT it guards.** The advisory
 * lock is transaction-scoped, so a caller that checks in one transaction and inserts in
 * another has a check that means nothing — two callers would both pass and both insert.
 *
 * A limit of `0` or less is treated as unlimited rather than as "refuse everything": a
 * plan whose limits have not been filled in should not take the platform down, and a
 * genuine "nobody may run anything" is a suspended tenant, which the runtime resolver
 * already refuses much earlier.
 */
export async function assertExecutionCapacity(
  client: PoolClient,
  resource: ExecutionResource,
  limits: ExecutionLimits | undefined,
  planKey: string,
): Promise<void> {
  // An absent limits object means the plan key did not resolve — a corrupt registry row,
  // or a plan removed from the catalogue while a tenant was still on it. Treated as
  // unlimited, not as zero: refusing every run because a *limit* could not be read would
  // take the tenant down to enforce a cap that exists to stop them taking others down.
  // The same reasoning as `limit <= 0` below, and it is why the parameter is optional.
  if (!limits) return;

  const limit =
    resource === 'agent runs' ? limits.concurrentAgentRuns : limits.concurrentWorkflowRuns;

  if (!Number.isFinite(limit) || limit <= 0) return;

  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [LOCK_KEYS[resource]]);

  const result = await client.query<{ count: string }>(COUNT_SQL[resource]);
  const running = Number(result.rows[0]?.count ?? '0');

  if (running >= limit) {
    // The same error the workspace cap raises, so a UI has one shape to handle and one
    // `plan_limit_exceeded` code to branch on. `details` carries the numbers, which is
    // what lets the message be "5 of 5 running" rather than a shrug.
    throw new PlanLimitExceededError(resource, limit, running, planKey);
  }
}

/** What a quota bar renders. Counted without the lock — a display never blocks a writer. */
export async function readExecutionUsage(
  db: { query: <R extends Record<string, unknown>>(text: string) => Promise<{ rows: R[] }> },
  limits: ExecutionLimits,
): Promise<{
  agentRuns: { running: number; limit: number };
  workflowRuns: { running: number; limit: number };
}> {
  const [agents, workflows] = await Promise.all([
    db.query<{ count: string }>(COUNT_SQL['agent runs']),
    db.query<{ count: string }>(COUNT_SQL['workflow runs']),
  ]);

  return {
    agentRuns: {
      running: Number(agents.rows[0]?.count ?? '0'),
      limit: limits.concurrentAgentRuns,
    },
    workflowRuns: {
      running: Number(workflows.rows[0]?.count ?? '0'),
      limit: limits.concurrentWorkflowRuns,
    },
  };
}
