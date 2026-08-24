/**
 * Placement and plan-transition behaviour.
 *
 * The rules under test are the ones that make a shared cluster safe to put two tenants
 * on, and the ones that decide what happens to a tenant's infrastructure when its plan
 * changes. Both are things a wrong answer to costs real money or real isolation, and
 * neither is visible from the type system.
 */
import { describe, expect, it } from 'vitest';
import { ConflictError, NotFoundError, tenantAppRole } from '@bmscore/shared';
import { createOrganisationWithTenant } from '../src/provisioning/create-organisation.js';
import {
  downgradeToFree,
  upgradeToDedicated,
  completeUpgradeToDedicated,
} from '../src/provisioning/plan-transitions.js';
import { DEFAULT_SHARED_CLUSTER_ID } from '../src/repositories/shared-clusters.repository.js';
import { SUBSCRIPTION_PLANS } from '../src/plans.js';
import type { ControlPlane } from '../src/control-plane.js';
import type { SharedCluster, TenantRegistryEntry } from '../src/types.js';

const ORG_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaa';
const ORG_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbb';

function sharedCluster(overrides: Partial<SharedCluster> = {}): SharedCluster {
  return {
    shared_cluster_id: DEFAULT_SHARED_CLUSTER_ID,
    aws_region: 'af-south-1',
    cluster_identifier: 'bms-test-shr-default',
    cluster_arn: 'arn:aws:rds:af-south-1:000000000000:cluster:bms-test-shr-default',
    writer_endpoint: 'shr-default.cluster.example',
    port: 5432,
    master_secret_arn: 'arn:aws:secretsmanager:af-south-1:000000000000:secret:shared-master',
    engine_version: '18.4',
    capacity_policy: 'standard',
    status: 'active',
    tenant_count: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/**
 * In-memory stand-in for the DynamoDB-backed repositories.
 *
 * Only the methods these paths touch, and they behave the way the real ones do in the
 * ways that matter here: `patch` skips undefined, `removeAttributes` actually deletes,
 * and `requireReady` refuses a cluster that is not usable.
 */
function fakeControlPlane(clusters: SharedCluster[] = [sharedCluster()]) {
  const registry = new Map<string, TenantRegistryEntry>();
  const clusterRows = new Map(clusters.map((c) => [c.shared_cluster_id, { ...c }]));
  const organisations: unknown[] = [];
  const memberships: unknown[] = [];
  const jobs: unknown[] = [];

  const controlPlane = {
    organisations: {
      create: async (organisation: unknown) => {
        organisations.push(organisation);
      },
    },
    memberships: {
      put: async (membership: unknown) => {
        memberships.push(membership);
      },
    },
    provisioningJobs: {
      put: async (job: unknown) => {
        jobs.push(job);
      },
    },
    tenantRegistry: {
      get: async (organisationId: string) => registry.get(organisationId),
      create: async (entry: TenantRegistryEntry) => {
        registry.set(entry.organisation_id, { ...entry });
        return entry;
      },
      patch: async (organisationId: string, patch: Partial<TenantRegistryEntry>) => {
        const current = registry.get(organisationId);
        if (!current) throw new ConflictError(`no entry for ${organisationId}`);
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) continue;
          (current as Record<string, unknown>)[key] = value;
        }
        return { ...current };
      },
      removeAttributes: async (organisationId: string, attributes: readonly string[]) => {
        const current = registry.get(organisationId);
        if (!current) throw new ConflictError(`no entry for ${organisationId}`);
        for (const attribute of attributes) {
          delete (current as Record<string, unknown>)[attribute];
        }
        return { ...current };
      },
    },
    sharedClusters: {
      get: async (id: string) => clusterRows.get(id),
      requireReady: async (id: string) => {
        const cluster = clusterRows.get(id);
        if (!cluster) throw new ConflictError(`Shared cluster '${id}' does not exist`);
        if (cluster.status !== 'active') {
          throw new ConflictError(`Shared cluster '${id}' is '${cluster.status}'`);
        }
        return cluster;
      },
      adjustTenantCount: async (id: string, delta: number) => {
        const cluster = clusterRows.get(id);
        if (!cluster) throw new ConflictError(`no cluster ${id}`);
        cluster.tenant_count += delta;
        return { ...cluster };
      },
      patch: async (id: string, patch: Partial<SharedCluster>) => {
        const cluster = clusterRows.get(id);
        if (!cluster) throw new ConflictError(`no cluster ${id}`);
        Object.assign(cluster, patch);
        return { ...cluster };
      },
    },
  } as unknown as ControlPlane;

  return { controlPlane, registry, clusterRows };
}

const baseInput = {
  name: 'Test Organisation',
  userId: 'cognito-sub-user-a',
  stage: 'test',
  awsRegion: 'af-south-1',
};

describe('tenantAppRole', () => {
  it('derives a distinct role per organisation', () => {
    // The whole reason a shared cluster is safe. A fixed name would make the second
    // tenant's provisioning reset the first tenant's password.
    expect(tenantAppRole(ORG_A)).not.toBe(tenantAppRole(ORG_B));
  });

  it('stays within Postgres identifier limits and starts with a letter', () => {
    const role = tenantAppRole(ORG_A);
    expect(role.length).toBeLessThanOrEqual(63);
    expect(role).toMatch(/^[a-z][a-z0-9_]*$/);
  });
});

describe('createOrganisationWithTenant placement', () => {
  it('places a dedicated plan on its own cluster, with nothing resolved yet', async () => {
    const { controlPlane } = fakeControlPlane();

    const { organisation, tenant } = await createOrganisationWithTenant(controlPlane, {
      ...baseInput,
      planKey: 'pro',
    });

    expect(tenant.infra_mode).toBe('dedicated');
    // Derived from the organisation id, which is what makes a replayed provisioning
    // workflow reuse the same cluster instead of creating a second one.
    expect(tenant.cluster_identifier).toBe(`bms-test-tnt-${organisation.organisation_id}`);
    expect(tenant.shared_cluster_id).toBeUndefined();
    // The cluster does not exist yet — the state machine fills these in. A dedicated
    // tenant arriving pre-populated would mean placement had invented an endpoint.
    expect(tenant.writer_endpoint).toBeUndefined();
    expect(tenant.cluster_arn).toBeUndefined();
    expect(tenant.engine_version).toBeUndefined();
  });

  it('defaults to a dedicated plan when none is named', async () => {
    const { controlPlane } = fakeControlPlane();

    const { tenant } = await createOrganisationWithTenant(controlPlane, baseInput);

    // Callers predating plans must keep getting the tenant they always got.
    expect(tenant.infra_mode).toBe('dedicated');
  });

  it('places a shared plan on the running shared cluster with connection details filled in', async () => {
    const { controlPlane, clusterRows } = fakeControlPlane();

    const { tenant } = await createOrganisationWithTenant(controlPlane, {
      ...baseInput,
      planKey: 'trial',
    });

    expect(tenant.infra_mode).toBe('shared');
    expect(tenant.shared_cluster_id).toBe(DEFAULT_SHARED_CLUSTER_ID);
    expect(tenant.cluster_identifier).toBe('bms-test-shr-default');
    // `host:port`, the form the registry uses everywhere.
    expect(tenant.writer_endpoint).toBe('shr-default.cluster.example:5432');
    expect(tenant.engine_version).toBe('18.4');
    expect(tenant.plan_status).toBe('trialing');
    expect(clusterRows.get(DEFAULT_SHARED_CLUSTER_ID)?.tenant_count).toBe(1);
  });

  it('gives each shared tenant its own database name on the one cluster', async () => {
    const { controlPlane } = fakeControlPlane();

    const first = await createOrganisationWithTenant(controlPlane, {
      ...baseInput,
      planKey: 'trial',
    });
    const second = await createOrganisationWithTenant(controlPlane, {
      ...baseInput,
      userId: 'cognito-sub-user-b',
      planKey: 'trial',
    });

    expect(first.tenant.cluster_identifier).toBe(second.tenant.cluster_identifier);
    // Same cluster, different databases — this is what isolation rests on.
    expect(first.tenant.database_name).not.toBe(second.tenant.database_name);
  });

  it('refuses to place a tenant on a shared cluster that is not active', async () => {
    const { controlPlane } = fakeControlPlane([sharedCluster({ status: 'full' })]);

    await expect(
      createOrganisationWithTenant(controlPlane, { ...baseInput, planKey: 'trial' }),
    ).rejects.toThrow(ConflictError);
  });

  it("lets an explicit capacity policy override the plan's", async () => {
    const { controlPlane } = fakeControlPlane();

    const { tenant } = await createOrganisationWithTenant(controlPlane, {
      ...baseInput,
      planKey: 'pro',
      capacityPolicy: 'enterprise',
    });

    expect(SUBSCRIPTION_PLANS.pro.capacityPolicy).toBe('standard');
    expect(tenant.capacity_policy).toBe('enterprise');
  });
});

describe('downgradeToFree', () => {
  async function seedDedicatedPaidTenant() {
    const { controlPlane, registry } = fakeControlPlane();
    const { organisation } = await createOrganisationWithTenant(controlPlane, {
      ...baseInput,
      planKey: 'pro',
    });
    return { controlPlane, registry, organisationId: organisation.organisation_id };
  }

  it('changes the plan without touching the infrastructure', async () => {
    const { controlPlane, organisationId } = await seedDedicatedPaidTenant();
    const before = await controlPlane.tenantRegistry.get(organisationId);

    const { tenant } = await downgradeToFree(controlPlane, organisationId);

    expect(tenant.plan_key).toBe('free');
    expect(tenant.plan_status).toBe('downgraded');
    // The documented, deliberate part: a non-payer keeps their dedicated cluster, and
    // keeps costing what it costs, until someone reclaims it on purpose.
    expect(tenant.infra_mode).toBe('dedicated');
    expect(tenant.cluster_identifier).toBe(before?.cluster_identifier);
    expect(tenant.status).toBe(before?.status);
  });

  it('is idempotent, so a retried payment notification is not an error', async () => {
    const { controlPlane, organisationId } = await seedDedicatedPaidTenant();

    await downgradeToFree(controlPlane, organisationId);
    const second = await downgradeToFree(controlPlane, organisationId);

    expect(second.tenant.plan_key).toBe('free');
  });

  it('refuses an organisation with no tenant', async () => {
    const { controlPlane } = fakeControlPlane();
    await expect(downgradeToFree(controlPlane, ORG_B)).rejects.toThrow(NotFoundError);
  });
});

describe('upgradeToDedicated', () => {
  async function seedActiveSharedTenant() {
    const { controlPlane, registry, clusterRows } = fakeControlPlane();
    const { organisation } = await createOrganisationWithTenant(controlPlane, {
      ...baseInput,
      planKey: 'trial',
    });
    const organisationId = organisation.organisation_id;
    // Provisioning would have filled this in; placement leaves it for the task.
    await controlPlane.tenantRegistry.patch(organisationId, {
      runtime_secret_arn: 'arn:aws:secretsmanager:af-south-1:000000000000:secret:tenant-app',
      status: 'active',
    });
    return { controlPlane, registry, clusterRows, organisationId };
  }

  const upgradeOptions = (startExecution: (input: unknown) => Promise<string | undefined>) => ({
    stage: 'test',
    clusterIdentifier: 'bms-test-tnt-target',
    writerIdentifier: 'bms-test-tnt-target-w1',
    startExecution: startExecution as never,
  });

  it('suspends the tenant before handing the migration off', async () => {
    const { controlPlane, organisationId } = await seedActiveSharedTenant();
    let statusWhenStarted: string | undefined;

    await upgradeToDedicated(
      controlPlane,
      organisationId,
      upgradeOptions(async () => {
        const entry = await controlPlane.tenantRegistry.get(organisationId);
        statusWhenStarted = entry?.status;
        return 'arn:execution';
      }),
    );

    // Load-bearing ordering: pg_dump reads a snapshot, so a write landing after it
    // starts is silently lost at cutover. Suspension is what prevents that write.
    expect(statusWhenStarted).toBe('suspended');
  });

  it('passes the source and shared-cluster details the migration needs', async () => {
    const { controlPlane, organisationId } = await seedActiveSharedTenant();
    let received: Record<string, unknown> | undefined;

    await upgradeToDedicated(
      controlPlane,
      organisationId,
      upgradeOptions(async (input) => {
        received = input as Record<string, unknown>;
        return 'arn:execution';
      }),
    );

    // Host and port apart: the registry stores `host:port`, the task connects with a host.
    expect(received?.sourceWriterEndpoint).toBe('shr-default.cluster.example');
    expect(received?.sourcePort).toBe(5432);
    expect(received?.sourceMasterSecretArn).toBe(
      'arn:aws:secretsmanager:af-south-1:000000000000:secret:shared-master',
    );
    expect(received?.sharedClusterId).toBe(DEFAULT_SHARED_CLUSTER_ID);
    expect(received?.planKey).toBe('pro');
  });

  it('puts the tenant back if the migration cannot even be started', async () => {
    const { controlPlane, organisationId } = await seedActiveSharedTenant();

    await expect(
      upgradeToDedicated(
        controlPlane,
        organisationId,
        upgradeOptions(() => Promise.reject(new Error('no state machine'))),
      ),
    ).rejects.toThrow('no state machine');

    // Nothing was copied and no cluster exists, so leaving it suspended would take a
    // working tenant offline over a failure to start.
    const entry = await controlPlane.tenantRegistry.get(organisationId);
    expect(entry?.status).toBe('active');
  });

  it('refuses a tenant already on dedicated infrastructure', async () => {
    const { controlPlane } = fakeControlPlane();
    const { organisation } = await createOrganisationWithTenant(controlPlane, {
      ...baseInput,
      planKey: 'pro',
    });
    await controlPlane.tenantRegistry.patch(organisation.organisation_id, {
      status: 'active',
      writer_endpoint: 'x:5432',
      runtime_secret_arn: 'arn:secret',
    });

    await expect(
      upgradeToDedicated(
        controlPlane,
        organisation.organisation_id,
        upgradeOptions(async () => 'arn:execution'),
      ),
    ).rejects.toThrow(ConflictError);
  });

  it('refuses a tenant that is not active', async () => {
    const { controlPlane, organisationId } = await seedActiveSharedTenant();
    await controlPlane.tenantRegistry.patch(organisationId, { status: 'provisioning' });

    await expect(
      upgradeToDedicated(
        controlPlane,
        organisationId,
        upgradeOptions(async () => 'arn:execution'),
      ),
    ).rejects.toThrow(ConflictError);
  });

  it('refuses a target plan that is not a dedicated one', async () => {
    const { controlPlane, organisationId } = await seedActiveSharedTenant();

    await expect(
      upgradeToDedicated(controlPlane, organisationId, {
        ...upgradeOptions(async () => 'arn:execution'),
        planKey: 'starter',
      }),
    ).rejects.toThrow(ConflictError);
  });
});

describe('completeUpgradeToDedicated', () => {
  it('cuts the tenant over and frees its slot on the shared cluster', async () => {
    const { controlPlane, clusterRows } = fakeControlPlane();
    const { organisation } = await createOrganisationWithTenant(controlPlane, {
      ...baseInput,
      planKey: 'trial',
    });
    const organisationId = organisation.organisation_id;

    const tenant = await completeUpgradeToDedicated(controlPlane, organisationId, {
      clusterIdentifier: 'bms-test-tnt-target',
      clusterArn: 'arn:aws:rds:af-south-1:000000000000:cluster:bms-test-tnt-target',
      writerEndpoint: 'target.cluster.example:5432',
      runtimeSecretArn: 'arn:aws:secretsmanager:af-south-1:000000000000:secret:tenant-app',
      engineVersion: '18.4',
      planKey: 'pro',
      capacityPolicy: 'standard',
      sharedClusterId: DEFAULT_SHARED_CLUSTER_ID,
    });

    expect(tenant.infra_mode).toBe('dedicated');
    expect(tenant.status).toBe('active');
    expect(tenant.writer_endpoint).toBe('target.cluster.example:5432');
    // Removed, not blanked — a leftover value would keep this tenant counted against a
    // cluster it no longer occupies.
    expect(tenant.shared_cluster_id).toBeUndefined();
    expect(clusterRows.get(DEFAULT_SHARED_CLUSTER_ID)?.tenant_count).toBe(0);
  });
});
