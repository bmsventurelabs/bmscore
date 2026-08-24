/**
 * The Tenant Registry's tolerance for a row it cannot parse.
 *
 * `listAll` is a full-table scan used by exactly the things that must keep working when
 * one tenant is in a bad state: the outbox reconciler's slow sweep, which is what makes
 * the outbox a guarantee rather than an optimisation, and the usage aggregator. Both
 * iterate every tenant and both already isolate per-tenant failures inside their loops —
 * but the scan happens *before* those loops, so a throw here stopped the sweep for the
 * entire estate before it began.
 *
 * A malformed row is reachable: DynamoDB's UpdateItem upserts, so any writer that
 * patches a row without asserting it exists can create one holding nothing but the
 * partition key. The state machine's MarkTenantFailed step did exactly that, and now
 * carries `attribute_exists(organisation_id)` to stop it — but the scan should survive
 * causes nobody has thought of yet, not just that one.
 */
import { describe, expect, it } from 'vitest';
import { TenantRegistryRepository } from '../src/repositories/tenant-registry.repository.js';
import type { TenantRegistryEntry } from '../src/types.js';

function entry(organisationId: string): TenantRegistryEntry {
  const now = '2026-08-24T00:00:00.000Z';
  return {
    tenant_id: '01m0ty3qsb2x1g5986ggnk04k8',
    organisation_id: organisationId,
    aws_region: 'af-south-1',
    cluster_identifier: `bms-dev-tnt-${organisationId}`,
    database_name: `tenant_${organisationId}`,
    s3_bucket: `bms-dev-tnt-${organisationId}`,
    capacity_policy: 'economy',
    infra_mode: 'dedicated',
    plan_key: 'pro',
    plan_status: 'active',
    schema_version: 5,
    status: 'active',
    cell_id: 'default',
    created_at: now,
    updated_at: now,
  };
}

/** A document client that returns exactly the items given, in one page. */
function clientReturning(items: unknown[]) {
  return {
    send: () => Promise.resolve({ Items: items, LastEvaluatedKey: undefined }),
  } as unknown as ConstructorParameters<typeof TenantRegistryRepository>[0];
}

const GOOD_A = '01m0ty3qsb1eb9db0mpjv1qh42';
const GOOD_B = '01m0ty3rgv22zsr0rsj8kaew37';

describe('listAll', () => {
  it('returns every well-formed row', async () => {
    const repo = new TenantRegistryRepository(
      clientReturning([entry(GOOD_A), entry(GOOD_B)]),
      'tenant-registry',
    );

    const all = await repo.listAll();

    expect(all.map((row) => row.organisation_id)).toEqual([GOOD_A, GOOD_B]);
    expect(repo.malformed).toEqual([]);
  });

  it('skips a row it cannot parse instead of failing the whole scan', async () => {
    // The shape MarkTenantFailed used to create: a key, a status, a timestamp, and
    // none of the attributes that describe where the tenant actually lives.
    const skeleton = {
      organisation_id: '01m0typoisonedrow0000000000',
      status: 'failed',
      updated_at: '2026-08-24T22:34:03.388Z',
    };

    const repo = new TenantRegistryRepository(
      clientReturning([entry(GOOD_A), skeleton, entry(GOOD_B)]),
      'tenant-registry',
    );

    const all = await repo.listAll();

    // The two healthy tenants are still swept. Before this, neither was.
    expect(all.map((row) => row.organisation_id)).toEqual([GOOD_A, GOOD_B]);
    expect(repo.malformed).toEqual(['01m0typoisonedrow0000000000']);
  });

  it('reports a malformed row by partition key so an operator can find it', async () => {
    const repo = new TenantRegistryRepository(
      clientReturning([{ status: 'failed' }]),
      'tenant-registry',
    );

    await repo.listAll();

    // Skipping silently would trade one loud failure for an invisible one.
    expect(repo.malformed).toEqual(['<no organisation_id>']);
  });

  it('does not accumulate reports across scans', async () => {
    const repo = new TenantRegistryRepository(
      clientReturning([{ organisation_id: 'bad' }]),
      'tenant-registry',
    );

    await repo.listAll();
    await repo.listAll();

    // The worker calls this every twenty minutes for the life of the process.
    expect(repo.malformed).toEqual(['bad']);
  });
});
