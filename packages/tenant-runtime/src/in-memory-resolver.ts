/**
 * In-memory tenant resolution for local development and unit tests.
 *
 * plan.md §53 (line 2056) requires TenantRuntime to support "a development adapter
 * that maps multiple fixture tenants to local PostgreSQL databases". Two fixture
 * tenants pointing at two databases on one local Postgres container is enough to
 * exercise — and to write regression tests against — the isolation rules, without
 * provisioning two real Aurora clusters.
 *
 * It implements the *same* fail-closed contract as the production resolver, so a
 * test that proves isolation here is testing the real behaviour, not a stub that
 * happens to agree.
 */
import { TenantAccessDeniedError, TenantNotReadyError } from '@bmscore/shared';
import type { Role, TenantStatus } from '@bmscore/control-plane';
import type {
  ResolveOptions,
  TenantAccess,
  TenantRuntime,
  TenantRuntimeResolver,
} from './types.js';

const DEFAULT_ALLOWED_STATUSES: readonly TenantStatus[] = ['active'];

export interface FixtureTenant {
  runtime: TenantRuntime;
  /** Which users may reach this tenant, and with what role. */
  members: Record<string, Role>;
}

export class InMemoryTenantRuntimeResolver implements TenantRuntimeResolver {
  private readonly tenants = new Map<string, FixtureTenant>();

  constructor(fixtures: readonly FixtureTenant[] = []) {
    for (const fixture of fixtures) this.add(fixture);
  }

  add(fixture: FixtureTenant): this {
    this.tenants.set(fixture.runtime.organisationId, fixture);
    return this;
  }

  async resolve(
    userId: string,
    organisationId: string,
    options: ResolveOptions = {},
  ): Promise<TenantAccess> {
    const allowStatuses = options.allowStatuses ?? DEFAULT_ALLOWED_STATUSES;
    const tenant = this.tenants.get(organisationId);

    // Same generic denial whether the org is unknown or simply not ours — no
    // enumeration oracle, matching the production resolver.
    const role = tenant?.members[userId];
    if (!tenant || !role) throw new TenantAccessDeniedError();

    if (!allowStatuses.includes(tenant.runtime.status)) {
      throw new TenantNotReadyError(tenant.runtime.status);
    }

    return { runtime: tenant.runtime, role };
  }
}
