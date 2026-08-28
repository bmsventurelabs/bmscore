/**
 * Subscription plans, and the infrastructure each one implies.
 *
 * plan.md §55 line 2128 lists billing/payments as a non-goal, and this file does not
 * change that: there is no price here, no payment provider and no invoice. What it adds
 * is the *placement* decision a low-cost tier needs — whether a tenant gets an Aurora
 * cluster to itself (`dedicated`, plan.md §2's original rule) or shares one with other
 * tenants (`shared`). Attaching money to these keys is later work; the seam is the plan
 * key.
 *
 * One editable table rather than tiers scattered through the codebase, matching how
 * `infra/cdk/lib/capacity-policies.ts` already holds the ACU ranges.
 *
 * Deliberately **not** imported by `infra/cdk`: that package depends only on
 * `@bmscore/shared`, and the provisioning state machine is told an `infraMode` rather
 * than a plan key so it never has to know the commercial catalog exists.
 */
import { z } from 'zod';
import type { CapacityPolicy } from './types.js';

/**
 * Where a tenant's PostgreSQL lives.
 *
 * `dedicated` is plan.md §2's core rule — one organisation, one isolated Aurora cluster.
 * `shared` places the tenant's database and role inside a cluster other tenants also use.
 * The isolation model is unchanged either way: a tenant is a database plus a role that
 * can reach only that database, which is what `verify:isolation` actually asserts. Only
 * the blast radius and the bill differ.
 */
export const InfraModeSchema = z.enum(['dedicated', 'shared']);
export type InfraMode = z.infer<typeof InfraModeSchema>;

export const PlanKeySchema = z.enum(['trial', 'free', 'starter', 'pro', 'enterprise']);
export type PlanKey = z.infer<typeof PlanKeySchema>;

/**
 * Where a tenant stands on its plan, independent of `TenantStatus` (which describes
 * whether the *infrastructure* is usable).
 *
 * `downgraded` is its own state rather than just `plan_key: 'free'` because it records
 * something the plan key cannot: this tenant arrived at free from a paid plan, so its
 * `infra_mode` may still be `dedicated` and contradict what `free` would normally imply.
 * An operator reconciling cost needs to be able to find exactly those tenants.
 */
export const PlanStatusSchema = z.enum(['active', 'trialing', 'downgraded']);
export type PlanStatus = z.infer<typeof PlanStatusSchema>;

/**
 * What a plan caps.
 *
 * Every plan names a real number. There is no `null`, no `Infinity` and no "unlimited":
 * a single comparison with no special case is worth more than a marketing word, and an
 * uncapped tier is a capacity claim nobody has load tested. Raising `enterprise` is a
 * one-line edit if a customer ever needs it.
 *
 * This is the first cap the platform actually enforces, and it enforces exactly one
 * thing — how many workspaces a tenant may *create*. It is deliberately not a general
 * quota system: the runtime-capacity gap (one tenant monopolising the worker fleet)
 * belongs to `TenantExecutionPolicy` and is untouched by this.
 */
export interface PlanLimits {
  /** Workspaces the tenant may create. Checked at creation only; never enforced retroactively. */
  workspaces: number;
  /**
   * Concurrent agent runs, and concurrent workflow runs, per tenant.
   *
   * This is `TenantExecutionPolicy` from plan.md §38, carried unimplemented from Phase 3
   * through every phase since. §5 was right about why the workspace cap did not
   * discharge it: **counting rows before an INSERT says nothing about one tenant
   * monopolising the worker fleet.** Database noisy neighbours are already removed by
   * siloed Aurora; shared *worker* capacity is what still needs fairness.
   *
   * §38 also says exact limits are configuration rather than architecture, which is why
   * they live here beside the plan rather than as constants in the runner.
   */
  concurrentAgentRuns: number;
  concurrentWorkflowRuns: number;
}

export interface PlanDefinition {
  key: PlanKey;
  name: string;
  infraMode: InfraMode;
  /**
   * Aurora scaling for this plan. For `dedicated` plans it configures the tenant's own
   * cluster. For `shared` plans it is recorded on the tenant but does **not** size
   * anything — the shared cluster's capacity is a property of the cluster, set once at
   * bootstrap, not of any tenant sitting on it.
   */
  capacityPolicy: CapacityPolicy;
  /** What this plan caps. See {@link PlanLimits}. */
  limits: PlanLimits;
  isTrial: boolean;
  /** Only meaningful when `isTrial`. Nothing enforces expiry yet — see the README gaps. */
  trialDays?: number;
}

export const SUBSCRIPTION_PLANS: Record<PlanKey, PlanDefinition> = {
  trial: {
    key: 'trial',
    name: 'Trial',
    infraMode: 'shared',
    capacityPolicy: 'economy',
    limits: { workspaces: 1, concurrentAgentRuns: 2, concurrentWorkflowRuns: 3 },
    isTrial: true,
    trialDays: 14,
  },
  free: {
    key: 'free',
    name: 'Free',
    infraMode: 'shared',
    capacityPolicy: 'economy',
    limits: { workspaces: 1, concurrentAgentRuns: 2, concurrentWorkflowRuns: 3 },
    isTrial: false,
  },
  starter: {
    key: 'starter',
    name: 'Starter',
    infraMode: 'shared',
    capacityPolicy: 'economy',
    limits: { workspaces: 3, concurrentAgentRuns: 5, concurrentWorkflowRuns: 10 },
    isTrial: false,
  },
  pro: {
    key: 'pro',
    name: 'Pro',
    infraMode: 'dedicated',
    capacityPolicy: 'standard',
    limits: { workspaces: 10, concurrentAgentRuns: 20, concurrentWorkflowRuns: 40 },
    isTrial: false,
  },
  enterprise: {
    key: 'enterprise',
    name: 'Enterprise',
    infraMode: 'dedicated',
    capacityPolicy: 'enterprise',
    limits: { workspaces: 50, concurrentAgentRuns: 100, concurrentWorkflowRuns: 200 },
    isTrial: false,
  },
};

/**
 * The plan a tenant gets when none is named.
 *
 * `pro` rather than `trial`, because it is the dedicated-cluster plan and every caller
 * that predates plans — the acceptance tests, `dev:seed-tenant`, an API client still
 * posting only `{name}` — was creating a dedicated tenant. Defaulting to `trial` would
 * silently move those onto shared infrastructure.
 */
export const DEFAULT_PLAN_KEY: PlanKey = 'pro';

export function planFor(key: PlanKey): PlanDefinition {
  return SUBSCRIPTION_PLANS[key];
}

/** The initial `plan_status` for a newly created tenant on this plan. */
export function initialPlanStatus(key: PlanKey): PlanStatus {
  return SUBSCRIPTION_PLANS[key].isTrial ? 'trialing' : 'active';
}
