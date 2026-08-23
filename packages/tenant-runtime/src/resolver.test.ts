/**
 * Regression tests for the launch-blocking isolation rules in plan.md §54:
 * "Tenant A cannot resolve Tenant B runtime" and "Browser organisation ID is never
 * trusted by itself".
 *
 * These run against both resolver implementations so the development adapter cannot
 * drift into being more permissive than production.
 */
import { describe, expect, it } from 'vitest';
import { TenantAccessDeniedError, TenantNotReadyError } from '@bmscore/shared';
import { ControlPlaneTenantRuntimeResolver } from './control-plane-resolver.js';
import { InMemoryTenantRuntimeResolver } from './in-memory-resolver.js';
import type { TenantRuntime, TenantRuntimeResolver } from './types.js';
import type { ControlPlane, Membership, TenantRegistryEntry } from '@bmscore/control-plane';

const USER_A = 'cognito-sub-user-a';
const USER_B = 'cognito-sub-user-b';
const ORG_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaa';
const ORG_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbb';

function runtime(organisationId: string, overrides: Partial<TenantRuntime> = {}): TenantRuntime {
  return {
    tenantId: organisationId,
    organisationId,
    clusterIdentifier: `bms-test-tnt-${organisationId}`,
    writerEndpoint: `${organisationId}.cluster.example`,
    databaseName: `tenant_${organisationId}`,
    secretArn: `arn:aws:secretsmanager:af-south-1:000000000000:secret:${organisationId}`,
    bucketName: `bms-test-tnt-${organisationId}`,
    schemaVersion: 1,
    capacityPolicy: 'standard',
    awsRegion: 'af-south-1',
    status: 'active',
    ...overrides,
  };
}

function registryEntry(
  organisationId: string,
  overrides: Partial<TenantRegistryEntry> = {},
): TenantRegistryEntry {
  const r = runtime(organisationId);
  return {
    tenant_id: r.tenantId,
    organisation_id: r.organisationId,
    aws_region: r.awsRegion,
    cluster_identifier: r.clusterIdentifier,
    cluster_arn: `arn:aws:rds:af-south-1:000000000000:cluster:${r.clusterIdentifier}`,
    writer_endpoint: r.writerEndpoint,
    database_name: r.databaseName,
    runtime_secret_arn: r.secretArn,
    s3_bucket: r.bucketName,
    engine_version: '16.4',
    capacity_policy: 'standard',
    schema_version: 1,
    status: 'active',
    cell_id: 'default',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Minimal fake standing in for the DynamoDB-backed repositories. */
function fakeControlPlane(
  memberships: Membership[],
  registry: TenantRegistryEntry[],
): ControlPlane {
  return {
    memberships: {
      getMembership: async (userId: string, organisationId: string) =>
        memberships.find((m) => m.user_id === userId && m.organisation_id === organisationId),
    },
    tenantRegistry: {
      get: async (organisationId: string) =>
        registry.find((e) => e.organisation_id === organisationId),
    },
  } as unknown as ControlPlane;
}

function membership(userId: string, organisationId: string): Membership {
  return {
    user_id: userId,
    organisation_id: organisationId,
    role: 'owner',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

const implementations: Array<[string, () => TenantRuntimeResolver]> = [
  [
    'ControlPlaneTenantRuntimeResolver',
    () =>
      new ControlPlaneTenantRuntimeResolver(
        fakeControlPlane(
          [membership(USER_A, ORG_A), membership(USER_B, ORG_B)],
          [registryEntry(ORG_A), registryEntry(ORG_B)],
        ),
      ),
  ],
  [
    'InMemoryTenantRuntimeResolver',
    () =>
      new InMemoryTenantRuntimeResolver([
        { runtime: runtime(ORG_A), members: { [USER_A]: 'owner' } },
        { runtime: runtime(ORG_B), members: { [USER_B]: 'owner' } },
      ]),
  ],
];

describe.each(implementations)('%s', (_name, build) => {
  it('resolves the caller’s own tenant', async () => {
    const { runtime: resolved, role } = await build().resolve(USER_A, ORG_A);
    expect(resolved.organisationId).toBe(ORG_A);
    expect(resolved.databaseName).toBe(`tenant_${ORG_A}`);
    expect(role).toBe('owner');
  });

  it('denies a member of one organisation access to another (plan.md line 2081)', async () => {
    await expect(build().resolve(USER_B, ORG_A)).rejects.toBeInstanceOf(TenantAccessDeniedError);
    await expect(build().resolve(USER_A, ORG_B)).rejects.toBeInstanceOf(TenantAccessDeniedError);
  });

  it('denies an unknown user', async () => {
    await expect(build().resolve('nobody', ORG_A)).rejects.toBeInstanceOf(TenantAccessDeniedError);
  });

  it('gives the same error for a non-existent organisation, leaking no existence signal', async () => {
    const forOther = await build()
      .resolve(USER_B, ORG_A)
      .catch((e: unknown) => e);
    const forMissing = await build()
      .resolve(USER_B, 'zzzzzzzzzzzzzzzzzzzzzzzzzz')
      .catch((e: unknown) => e);

    expect(forOther).toBeInstanceOf(TenantAccessDeniedError);
    expect(forMissing).toBeInstanceOf(TenantAccessDeniedError);
    expect((forOther as Error).message).toBe((forMissing as Error).message);
  });
});

describe('tenant status gating', () => {
  const provisioning = new InMemoryTenantRuntimeResolver([
    { runtime: runtime(ORG_A, { status: 'provisioning' }), members: { [USER_A]: 'owner' } },
  ]);

  it('refuses a tenant whose data plane is not ready', async () => {
    await expect(provisioning.resolve(USER_A, ORG_A)).rejects.toBeInstanceOf(TenantNotReadyError);
  });

  it('allows the polling path to observe a provisioning tenant explicitly', async () => {
    const { runtime: resolved } = await provisioning.resolve(USER_A, ORG_A, {
      allowStatuses: ['provisioning', 'active'],
    });
    expect(resolved.status).toBe('provisioning');
  });

  it('checks membership before status, so a non-member never learns the status', async () => {
    await expect(
      provisioning.resolve(USER_B, ORG_A, { allowStatuses: ['provisioning', 'active'] }),
    ).rejects.toBeInstanceOf(TenantAccessDeniedError);
  });
});

describe('ControlPlaneTenantRuntimeResolver', () => {
  it('refuses to return an active runtime with missing physical attributes', async () => {
    const resolver = new ControlPlaneTenantRuntimeResolver(
      fakeControlPlane(
        [membership(USER_A, ORG_A)],
        [registryEntry(ORG_A, { writer_endpoint: undefined })],
      ),
    );
    await expect(resolver.resolve(USER_A, ORG_A)).rejects.toThrow(/missing: writer_endpoint/);
  });

  it('denies when a membership exists but the registry entry does not', async () => {
    const resolver = new ControlPlaneTenantRuntimeResolver(
      fakeControlPlane([membership(USER_A, ORG_A)], []),
    );
    await expect(resolver.resolve(USER_A, ORG_A)).rejects.toBeInstanceOf(TenantAccessDeniedError);
  });
});
