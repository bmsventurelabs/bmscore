/**
 * Aurora Serverless v2 capacity tiers (plan.md §10, lines 447-486).
 *
 * ⚠ THESE ACU VALUES ARE PLACEHOLDERS AND HAVE NOT BEEN LOAD TESTED.
 *
 * plan.md line 455 is explicit: "do not invent fixed ACU numbers before load
 * testing." The tiering *mechanism* is Phase 1 scope; choosing real numbers is Phase 6
 * work (line 2634). They are surfaced here as one editable table rather than scattered
 * through the state machine so that tuning is a single, obvious change.
 *
 * `economy` uses minCapacity 0 to allow auto-pause (line 462), which only works
 * because TenantConnectionManager evicts idle pools and closes their connections
 * (line 467) — an always-open connection would hold the instance awake and bill for it.
 * Note that minCapacity 0 requires a sufficiently recent engine version; the
 * provisioner discovers the version at runtime rather than assuming one.
 */
export interface CapacityRange {
  minCapacity: number;
  maxCapacity: number;
}

export const CAPACITY_POLICIES: Record<string, CapacityRange> = {
  economy: { minCapacity: 0, maxCapacity: 4 },
  standard: { minCapacity: 0.5, maxCapacity: 8 },
  enterprise: { minCapacity: 2, maxCapacity: 32 },
};

export const DEFAULT_CAPACITY_POLICY = 'standard';
