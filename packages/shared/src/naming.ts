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

/**
 * Everything a dedicated tenant cluster's identifier starts with.
 *
 * Exported because CloudWatch cannot be told about tenants one at a time: clusters are
 * created by the provisioning state machine long after a deploy, so the dashboards and
 * alarms in `ObservabilityStack` match them with a `SEARCH()` over this prefix. Deriving
 * it here keeps that search and the names it must match in one place.
 */
export function tenantClusterIdentifierPrefix(stage: string): string {
  return `${PREFIX}-${stage}-tnt-`;
}

export function tenantClusterIdentifier(stage: string, organisationId: string): string {
  assertValidId(organisationId, 'organisationId');
  return `${tenantClusterIdentifierPrefix(stage)}${organisationId}`;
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
 * Login role the application connects as, derived per organisation.
 *
 * **This must never go back to being a fixed name.** Postgres roles are cluster-wide,
 * not per-database, so a single `bmscore_app` is only safe while every tenant owns its
 * own cluster. The moment two tenants share one — which the `shared` infra mode does by
 * design — a fixed name means the second tenant's provisioning finds the role already
 * present and, per `ensureLoginRole`'s idempotency contract, *resets its password to the
 * second tenant's*: the first tenant is locked out of their own database and the second
 * holds a role with grants on it.
 *
 * Derived for dedicated tenants too, not just shared ones. One mechanism means the
 * isolation property does not depend on which infra mode a tenant happens to be in.
 *
 * 12-character prefix + a 26-character id is 38 bytes, comfortably inside Postgres's
 * 63-byte identifier limit. The prefix also guarantees a leading letter, which our ids
 * do not (they may start with a digit).
 */
export function tenantAppRole(organisationId: string): string {
  assertValidId(organisationId, 'organisationId');
  return `bmscore_app_${organisationId}`;
}

/**
 * Aurora cluster hosting many tenants at once (`infra_mode: 'shared'`).
 *
 * Named from the shared-cluster id rather than an organisation id, because it belongs
 * to the platform rather than to any one tenant: it is bootstrapped once by
 * `scripts/provision-shared-cluster.ts` and outlives every tenant placed on it.
 */
export function sharedClusterIdentifier(stage: string, sharedClusterId: string): string {
  return `${sharedClusterIdentifierPrefix(stage)}${sharedClusterId}`;
}

/** As `tenantClusterIdentifierPrefix`, for the clusters that carry many tenants. */
export function sharedClusterIdentifierPrefix(stage: string): string {
  return `${PREFIX}-${stage}-shr-`;
}

export function sharedClusterWriterIdentifier(stage: string, sharedClusterId: string): string {
  return `${sharedClusterIdentifier(stage, sharedClusterId)}-w1`;
}

/**
 * Tags for the shared cluster. Deliberately **not** tagged
 * `bmscore:managed-by=tenant-provisioning`: `scripts/teardown-tenants.ts` matches on that
 * value to find per-tenant resources to delete, and the shared cluster must survive a
 * tenant teardown — it is not any single tenant's to destroy.
 */
export function sharedClusterResourceTags(
  stage: string,
  sharedClusterId: string,
): Record<string, string> {
  return {
    'bmscore:stage': stage,
    'bmscore:shared-cluster-id': sharedClusterId,
    'bmscore:managed-by': 'shared-cluster-bootstrap',
    environment: stage,
  };
}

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

/**
 * What every control-plane table name starts with.
 *
 * Exported for the same reason the cluster prefixes are: `ObservabilityStack` watches
 * the tables as a set with a CloudWatch `SEARCH()`, and a hand-typed prefix there would
 * be a second definition of a name this function already owns.
 */
export function controlPlaneTablePrefix(stage: string): string {
  return `bmscore-${stage}-`;
}

/** DynamoDB control-plane table names, resolved from the stage. */
export function controlPlaneTableName(
  stage: string,
  table:
    | 'organisations'
    | 'memberships'
    | 'users'
    | 'invitations'
    | 'api-keys'
    | 'tenant-registry'
    | 'provisioning-jobs'
    | 'tenant-usage-daily'
    | 'template-installations'
    | 'shared-clusters'
    | 'email-templates'
    | 'email-log'
    | 'channel-endpoints',
): string {
  return `${controlPlaneTablePrefix(stage)}${table}`;
}
