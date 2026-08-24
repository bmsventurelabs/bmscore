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
    isTrial: true,
    trialDays: 14,
  },
  free: {
    key: 'free',
    name: 'Free',
    infraMode: 'shared',
    capacityPolicy: 'economy',
    isTrial: false,
  },
  starter: {
    key: 'starter',
    name: 'Starter',
    infraMode: 'shared',
    capacityPolicy: 'economy',
    isTrial: false,
  },
  pro: {
    key: 'pro',
    name: 'Pro',
    infraMode: 'dedicated',
    capacityPolicy: 'standard',
    isTrial: false,
  },
  enterprise: {
    key: 'enterprise',
    name: 'Enterprise',
    infraMode: 'dedicated',
    capacityPolicy: 'enterprise',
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
