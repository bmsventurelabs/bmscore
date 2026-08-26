/**
 * A `TenantRuntime` for tests.
 *
 * Six packages each grew their own `createTestTenant` helper, and every one of them
 * builds this object by hand. That is how all six ended up missing `infraMode`,
 * `planKey` and `planStatus` without anything noticing: test files are excluded from
 * `tsc -b`, so a literal that no longer satisfies the interface compiles anyway and the
 * drift is invisible until something reads the missing field at run time.
 *
 * This file is *shipped* — `src/`, not `test/` — so it is type-checked on every build.
 * That is the entire point of it: the fixture cannot fall behind the type, because
 * falling behind the type is now a build failure.
 *
 * It deliberately does not open a database or know how one is created. Each package's
 * `createTestTenant` still owns provisioning; it just stops hand-rolling this object.
 */
import type { TenantRuntime } from './types.js';

/**
 * The local-development credentials scheme. `TenantConnectionManager` parses this the
 * same way it parses a real Secrets Manager ARN, so a test exercises the production
 * construction path rather than a shortcut around it.
 */
export function localSecretRef(user: string, password: string): string {
  return `local://${user}:${password}`;
}

/**
 * An organisation id of the right shape.
 *
 * Ids are validated as 26 characters, so a test that passes a short label gets a
 * padded one rather than a validation failure three layers down.
 */
export function testOrganisationId(seed: string): string {
  return `org${seed}`.padEnd(26, '0').slice(0, 26);
}

export type TestRuntimeOverrides = Partial<TenantRuntime>;

/**
 * Builds a runtime with plausible defaults for every field.
 *
 * `planKey: 'pro'` matches `DEFAULT_PLAN_KEY`, so a test that does not care about plans
 * gets the same plan a caller who names none would get — including its workspace limit,
 * which is what a test asserting the limit will want to override.
 */
export function makeTestRuntime(overrides: TestRuntimeOverrides = {}): TenantRuntime {
  const suffix = overrides.tenantId?.replace(/^tnt_/, '') ?? 'test';

  return {
    tenantId: `tnt_${suffix}`,
    organisationId: testOrganisationId(suffix),
    clusterIdentifier: `cluster-${suffix}`,
    writerEndpoint: 'localhost:5432',
    databaseName: `tenant_${suffix}`,
    secretArn: localSecretRef('bmscore', 'bmscore_local'),
    bucketName: `bucket-${suffix}`,
    schemaVersion: 0,
    capacityPolicy: 'standard',
    infraMode: 'dedicated',
    planKey: 'pro',
    planStatus: 'active',
    awsRegion: 'af-south-1',
    status: 'active',
    ...overrides,
  };
}
