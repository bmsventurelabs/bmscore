/**
 * Deterministic per-tenant AWS resource names.
 *
 * Provisioning must be idempotent — "a retry must not create a second tenant
 * cluster" (plan.md §9, line 412). Deriving every physical name from the
 * organisation id rather than generating a fresh one per attempt is what makes
 * that possible: a replayed step either creates the resource or collides with the
 * one it created last time, which the provisioner treats as success.
 *
 * Organisation ids are 26 lowercase base32 characters (see ids.ts), chosen so they
 * satisfy the intersection of RDS identifier rules (letters, digits, hyphens; must
 * start with a letter; max 63) and S3 bucket rules (lowercase, no underscores).
 */
import { assertValidId } from './ids.js';

/** Short prefix keeps derived names comfortably inside the 63-character limits. */
const PREFIX = 'bms';

export function tenantClusterIdentifier(stage: string, organisationId: string): string {
  assertValidId(organisationId, 'organisationId');
  return `${PREFIX}-${stage}-tnt-${organisationId}`;
}

export function tenantWriterIdentifier(stage: string, organisationId: string): string {
  return `${tenantClusterIdentifier(stage, organisationId)}-w1`;
}

export function tenantBucketName(stage: string, organisationId: string): string {
  assertValidId(organisationId, 'organisationId');
  return `${PREFIX}-${stage}-tnt-${organisationId}`;
}

/**
 * Postgres database name. Underscore-prefixed segment because Postgres identifiers
 * may not start with a digit and our ids can.
 */
export function tenantDatabaseName(organisationId: string): string {
  assertValidId(organisationId, 'organisationId');
  return `tenant_${organisationId}`;
}

/**
 * Secrets Manager secret holding the tenant's application-role credentials. Only the
 * ARN of this secret is ever written to the Tenant Registry — never the password
 * itself (plan.md §6, line 283).
 */
export function tenantSecretName(stage: string, organisationId: string): string {
  assertValidId(organisationId, 'organisationId');
  return `bmscore/${stage}/tenant/${organisationId}/app-credentials`;
}

/**
 * Login role the application connects as. Fixed per tenant database rather than
 * derived, because each tenant already has its own isolated cluster.
 */
export const TENANT_APP_ROLE = 'bmscore_app';

/**
 * Tags applied to every dynamically provisioned tenant resource.
 *
 * Two parallel sets, deliberately:
 *
 *   - The `bmscore:`-prefixed keys are the platform's own. `scripts/teardown-tenants.ts`
 *     matches on `bmscore:managed-by` + `bmscore:stage` to find resources CloudFormation
 *     cannot see, so **renaming these silently breaks `infra:down`** and leaves Aurora
 *     clusters billing (the failure shape Appendix A3.5 records).
 *   - `tenant_id` / `organisation_id` / `environment` are the literal keys plan.md §49
 *     lines 1926-1934 names. They exist to be activated as AWS Cost Allocation Tags in
 *     the Billing console, which matches on the exact key string.
 *
 * Duplication is the point: one set is operational, the other is billing's.
 */
export function tenantResourceTags(
  stage: string,
  organisationId: string,
  tenantId: string,
): Record<string, string> {
  return {
    'bmscore:stage': stage,
    'bmscore:organisation-id': organisationId,
    'bmscore:tenant-id': tenantId,
    'bmscore:managed-by': 'tenant-provisioning',
    organisation_id: organisationId,
    tenant_id: tenantId,
    environment: stage,
  };
}

/** DynamoDB control-plane table names, resolved from the stage. */
export function controlPlaneTableName(
  stage: string,
  table:
    | 'organisations'
    | 'memberships'
    | 'tenant-registry'
    | 'provisioning-jobs'
    | 'tenant-usage-daily'
    | 'template-installations',
): string {
  return `bmscore-${stage}-${table}`;
}
