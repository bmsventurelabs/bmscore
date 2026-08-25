/**
 * Aurora Serverless v2 capacity tiers (plan.md §10, lines 447-486).
 *
 * Load tested in Phase 6 Stage B — see `docs/load-test-results.md`.
 *
 * plan.md line 455 is explicit: "do not invent fixed ACU numbers before load testing."
 * The testing has now happened, and its finding was that these ceilings are not the
 * constraint and never came close to being one. Under 200 concurrent virtual users
 * driving ~256 requests a second, a `standard` cluster peaked at **5 ACU of its 16 ACU
 * ceiling**, held 13 connections, and reported commit latency flat at 0.78 ms
 * throughout. The bottleneck was an API task's CPU; Aurora contributed under 1% of
 * user-visible latency.
 *
 * So the ceilings are deliberately unchanged. Raising a limit nothing approached would
 * be inventing numbers by a different route — the measurement's job was as much to rule
 * things out as to size them.
 *
 * One floor did change. See `enterprise` below.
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
  /**
   * The floor was 2 ACU. It is now 0.5, matching `standard`.
   *
   * A 2 ACU floor cannot pause and cannot scale below itself, so an enterprise cluster
   * billed about $47 a week to sit completely idle — before serving a single request.
   * What it bought was faster response to a cold burst. What the load test showed is
   * that Aurora was never the thing responding slowly: a `standard` cluster starting
   * from 0.5 ACU absorbed 256 req/s without its commit latency moving off 0.78 ms.
   *
   * The ceiling stays at 32, which is what actually distinguishes the tier — headroom
   * when a large tenant needs it, rather than a permanent floor it pays for whether it
   * needs it or not.
   */
  enterprise: { minCapacity: 0.5, maxCapacity: 32 },
};

export const DEFAULT_CAPACITY_POLICY = 'standard';
