/**
 * In-process tenant provisioning for a shared-plan organisation in local development.
 *
 * Follows the precedent `startTemplateInstallation` set in Phase 5 (plan.md E4.5): when
 * there is no state machine to hand work to, and the work is genuinely doable here, do
 * it here rather than leaving the tenant stuck.
 *
 * The reason this is possible for shared plans and not for dedicated ones is the whole
 * point of shared plans. A dedicated tenant needs an Aurora cluster created and waited
 * on, which local development does not emulate — so `pnpm dev:seed-tenant` fakes it out
 * of band and a locally created dedicated organisation stays `provisioning` forever. A
 * shared tenant needs no cluster: its cluster is the Docker Postgres already running.
 * Everything left — create a role, create a database, run the real migrations — is
 * exactly what the seeder does, and what `provision-database.ts` does on AWS.
 *
 * This means the trial signup path, which is the one this whole tier exists to serve,
 * can be exercised end to end locally through the ordinary API.
 *
 * It is **not** a second implementation of provisioning: it calls the same
 * `runTenantMigrations` and `setupLangGraphPersistence` the AWS task calls, in the same
 * order, and produces a registry row of the same shape.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { CreateOrganisationResult } from '@bmscore/control-plane';
import {
  ensureDatabase,
  ensureLoginRole,
  executeFormatted,
  parseLocalSecretRef,
  runTenantMigrations,
  schemaVersionFrom,
  setupLangGraphPersistence,
} from '@bmscore/tenant-db';
import { isLocalMode, tenantAppRole } from '@bmscore/shared';
import type { AppContext } from '../context.js';

const { Client } = pg;

function splitEndpoint(endpoint: string): [string, number] {
  const separator = endpoint.lastIndexOf(':');
  if (separator === -1) return [endpoint, 5432];
  const port = Number(endpoint.slice(separator + 1));
  return Number.isInteger(port) ? [endpoint.slice(0, separator), port] : [endpoint, 5432];
}

export async function provisionSharedTenantLocally(
  context: AppContext,
  result: CreateOrganisationResult,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  // The caller already checks this. It is checked again here because the row this
  // writes carries a password in `runtime_secret_arn`, and a write that only a caller
  // stands between and a real registry is one refactor away from happening.
  if (!isLocalMode(env)) {
    throw new Error(
      'provisionSharedTenantLocally is for local development only and requires ' +
        'BMSCORE_RUNTIME_MODE=local. Deployed provisioning runs through Step Functions, ' +
        'which writes a Secrets Manager ARN rather than literal credentials.',
    );
  }

  const { tenant } = result;
  if (!tenant.shared_cluster_id) {
    throw new Error('Tenant is on shared infrastructure but names no shared cluster');
  }

  const cluster = await context.controlPlane.sharedClusters.requireReady(tenant.shared_cluster_id);
  const [host, port] = splitEndpoint(`${cluster.writer_endpoint}:${cluster.port}`);

  // `local://user:password`, the same scheme the credentials provider understands, so
  // no Secrets Manager call and no AWS account are needed.
  const master = parseLocalSecretRef(cluster.master_secret_arn);

  const roleName = tenantAppRole(tenant.organisation_id);
  const password = randomBytes(24).toString('base64url');

  const admin = new Client({
    host,
    port,
    database: cluster.admin_database,
    user: master.username,
    password: master.password,
  });

  await admin.connect();
  try {
    await ensureLoginRole(admin, roleName, password);
    await ensureDatabase(admin, tenant.database_name, roleName);
    await executeFormatted(admin, 'GRANT CONNECT, CREATE, TEMPORARY ON DATABASE %I TO %I', [
      tenant.database_name,
      roleName,
    ]);
    // The isolation guarantee: Postgres grants CONNECT to PUBLIC on a new database, so
    // without this every tenant role on this cluster could reach every other tenant's
    // database.
    await executeFormatted(admin, 'REVOKE ALL ON DATABASE %I FROM PUBLIC', [tenant.database_name]);
  } finally {
    await admin.end();
  }

  const connection = { host, port, database: tenant.database_name, user: roleName, password };
  const applied = await runTenantMigrations({ connection, logger: context.logger });
  await setupLangGraphPersistence({ connection, logger: context.logger });

  await context.controlPlane.tenantRegistry.patch(tenant.organisation_id, {
    runtime_secret_arn: `local://${roleName}:${password}`,
    schema_version: schemaVersionFrom(applied),
    writer_endpoint: `${host}:${String(port)}`,
    status: 'active',
  });

  context.logger.info('provisioned shared tenant in-process (local mode)', {
    organisation_id: tenant.organisation_id,
    database_name: tenant.database_name,
    shared_cluster_id: tenant.shared_cluster_id,
    migrations: applied.length,
  });
}
