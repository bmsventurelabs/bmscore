/**
 * Moves a tenant's database off a shared Aurora cluster onto a dedicated one.
 *
 * Runs as a one-shot Fargate task from the upgrade state machine, in the same image and
 * task definition as the other two entrypoints — it needs exactly what they need (a
 * native PostgreSQL connection inside the VPC, no execution ceiling) and nothing more.
 *
 * The tenant is already `suspended` when this starts. That is load-bearing rather than
 * tidy: `pg_dump` reads a consistent snapshot taken when it begins, so a write that
 * lands afterwards is in the source database and not in the dump, and would be silently
 * lost at cutover. Suspension is what guarantees there are no such writes.
 *
 * Order of operations is chosen so that every failure leaves the tenant recoverable on
 * its *source* cluster:
 *
 *   1. dump the source          — source untouched
 *   2. create role + restore    — source untouched
 *   3. flip the registry        — the cutover; tenant is now dedicated and active
 *   4. drop the source database — only after the registry says nobody will read it
 *
 * A crash before (3) leaves an orphaned dedicated cluster and a working shared tenant:
 * wasteful, but correct, and the operator re-runs the transition. A crash after (3) has
 * already succeeded from the tenant's point of view; only the cleanup in (4) is left,
 * and that is reported rather than retried.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import {
  CapacityPolicySchema,
  ControlPlane,
  completeUpgradeToDedicated,
  PlanKeySchema,
} from '@bmscore/control-plane';
import { createLogger, type Logger } from '@bmscore/shared';
import { auroraTlsOptions, ensureLoginRole, executeFormatted } from '@bmscore/tenant-db';
import { readMigrateTaskInput, type MigrateTaskInput } from './config.js';

const { Client } = pg;

interface Credentials {
  username: string;
  password: string;
}

async function readSecret(secrets: SecretsManagerClient, secretId: string): Promise<Credentials> {
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (!result.SecretString) throw new Error(`Secret ${secretId} has no value`);
  return JSON.parse(result.SecretString) as Credentials;
}

/**
 * Runs a Postgres CLI tool with the password supplied out of band.
 *
 * `PGPASSWORD` rather than a connection URI: a URI puts the password in `argv`, where
 * any other process on the host can read it from `/proc`, and into any log line that
 * echoes the command. plan.md line 1956 forbids logging credentials; this keeps them out
 * of the places that would do it accidentally.
 */
function runPgTool(
  command: string,
  args: string[],
  password: string,
  logger: Logger,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, PGPASSWORD: password },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      logger.info(`${command} output`, { output: chunk.toString().trim().slice(0, 500) });
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        if (stderr.trim())
          logger.warn(`${command} warnings`, { stderr: stderr.trim().slice(0, 2000) });
        resolve();
        return;
      }
      reject(new Error(`${command} exited ${code}: ${stderr.trim().slice(0, 2000)}`));
    });
  });
}

/**
 * Copies the tenant's schema and data across.
 *
 * Custom format (`-Fc`) rather than plain SQL so `pg_restore` can be told `--no-owner`:
 * the dump names the source role as owner of everything, and while the role name is the
 * same on both clusters, relying on that coincidence would break the moment either side
 * regenerated it. `--no-owner` makes the restoring role — which *is* the tenant's app
 * role — the owner of everything it creates.
 *
 * `--no-acl` for the same reason: grants referencing roles that do not exist on the new
 * cluster would fail, and the only grants that matter were just re-established by
 * `ensureTargetRole`.
 */
async function copyDatabase(
  input: MigrateTaskInput,
  app: Credentials,
  logger: Logger,
): Promise<void> {
  const workDir = await mkdtemp(join(tmpdir(), 'bmscore-migrate-'));
  const dumpFile = join(workDir, 'tenant.dump');

  try {
    logger.info('dumping tenant database from shared cluster', {
      source: input.sourceWriterEndpoint,
      database_name: input.databaseName,
    });

    await runPgTool(
      'pg_dump',
      [
        '--host',
        input.sourceWriterEndpoint,
        '--port',
        String(input.sourcePort),
        '--username',
        app.username,
        '--dbname',
        input.databaseName,
        '--format',
        'custom',
        '--no-owner',
        '--no-acl',
        '--file',
        dumpFile,
      ],
      app.password,
      logger,
    );

    logger.info('restoring tenant database into dedicated cluster', {
      target: input.writerEndpoint,
    });

    await runPgTool(
      'pg_restore',
      [
        '--host',
        input.writerEndpoint,
        '--port',
        String(input.port),
        '--username',
        app.username,
        '--dbname',
        input.databaseName,
        '--no-owner',
        '--no-acl',
        // The target database was created with the cluster and is empty apart from the
        // extensions Aurora installs, so a clash here is a real problem rather than
        // noise — `--exit-on-error` makes it fail the task instead of producing a
        // half-restored tenant that looks like it worked.
        '--exit-on-error',
        dumpFile,
      ],
      app.password,
      logger,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Recreates the tenant's login role on the new cluster with its existing password. */
async function ensureTargetRole(
  input: MigrateTaskInput,
  master: Credentials,
  app: Credentials,
  logger: Logger,
): Promise<void> {
  const admin = new Client({
    host: input.writerEndpoint,
    port: input.port,
    database: input.adminDatabase,
    user: master.username,
    password: master.password,
    ssl: auroraTlsOptions(),
  });

  await admin.connect();
  try {
    // Same password as on the shared cluster, so the tenant's existing Secrets Manager
    // secret stays valid and no rotation has to be coordinated with the cutover.
    await ensureLoginRole(admin, app.username, app.password);
    await executeFormatted(admin, 'GRANT CONNECT, CREATE, TEMPORARY ON DATABASE %I TO %I', [
      input.databaseName,
      app.username,
    ]);
    await executeFormatted(admin, 'REVOKE ALL ON DATABASE %I FROM PUBLIC', [input.databaseName]);
    logger.info('tenant role recreated on dedicated cluster', { role: app.username });
  } finally {
    await admin.end();
  }

  const tenantDb = new Client({
    host: input.writerEndpoint,
    port: input.port,
    database: input.databaseName,
    user: master.username,
    password: master.password,
    ssl: auroraTlsOptions(),
  });
  await tenantDb.connect();
  try {
    await tenantDb.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    // pg_restore recreates `public` objects as the app role, which needs to own the
    // schema itself to do so.
    await executeFormatted(tenantDb, 'ALTER SCHEMA public OWNER TO %I', [app.username]);
  } finally {
    await tenantDb.end();
  }
}

/**
 * Reclaims the tenant's slot on the shared cluster.
 *
 * Runs only after the registry has been flipped, so nothing can still be reading the
 * database being dropped. `FORCE` terminates any connection that outlived the
 * suspension — an evicted-but-not-yet-closed pool, say — because `DROP DATABASE`
 * otherwise fails outright while even one session remains attached.
 */
async function dropSourceDatabase(
  input: MigrateTaskInput,
  sourceMaster: Credentials,
  appRole: string,
  logger: Logger,
): Promise<void> {
  const admin = new Client({
    host: input.sourceWriterEndpoint,
    port: input.sourcePort,
    database: input.adminDatabase,
    user: sourceMaster.username,
    password: sourceMaster.password,
    ssl: auroraTlsOptions(),
  });

  await admin.connect();
  try {
    await executeFormatted(admin, 'DROP DATABASE IF EXISTS %I WITH (FORCE)', [input.databaseName]);
    // The role is per-organisation, so dropping it cannot affect any other tenant on
    // this cluster — which is exactly why `tenantAppRole` derives it.
    await executeFormatted(admin, 'DROP ROLE IF EXISTS %I', [appRole]);
    logger.info('reclaimed tenant slot on shared cluster', {
      database_name: input.databaseName,
      role: appRole,
    });
  } finally {
    await admin.end();
  }
}

async function main(): Promise<void> {
  const input = readMigrateTaskInput();
  const logger = createLogger({
    service: 'migrate-tenant',
    organisation_id: input.organisationId,
  });

  const planKey = PlanKeySchema.parse(input.planKey);
  const capacityPolicy = CapacityPolicySchema.parse(input.capacityPolicy);

  const controlPlane = ControlPlane.fromEnv();
  const secrets = new SecretsManagerClient({ region: input.awsRegion });

  const [app, targetMaster, sourceMaster] = await Promise.all([
    readSecret(secrets, input.sourceSecretArn),
    readSecret(secrets, input.masterSecretArn),
    readSecret(secrets, input.sourceMasterSecretArn),
  ]);

  logger.info('starting shared to dedicated migration', {
    database_name: input.databaseName,
    cluster_identifier: input.clusterIdentifier,
  });

  await ensureTargetRole(input, targetMaster, app, logger);
  await copyDatabase(input, app, logger);

  // The cutover. Everything before this is reversible by walking away; after it, the
  // tenant is serving from its new cluster.
  await completeUpgradeToDedicated(controlPlane, input.organisationId, {
    clusterIdentifier: input.clusterIdentifier,
    clusterArn: input.clusterArn,
    writerEndpoint: `${input.writerEndpoint}:${input.port}`,
    // Unchanged: the same secret, holding the same credentials, now describing a role on
    // a different cluster. `TenantConnectionManager` notices the move by the endpoint
    // rather than by the ARN, which is why that check exists.
    runtimeSecretArn: input.sourceSecretArn,
    engineVersion: input.engineVersion,
    planKey,
    capacityPolicy,
    sharedClusterId: input.sharedClusterId,
  });

  logger.info('tenant cut over to dedicated cluster');

  // Best effort. The tenant is already live on its new cluster, and failing the task
  // here would report a successful migration as a failure — and invite a retry that
  // would try to restore over the database the tenant is now using.
  try {
    await dropSourceDatabase(input, sourceMaster, app.username, logger);
  } catch (error) {
    logger.error('tenant migrated but its shared-cluster database could not be dropped', {
      error,
      database_name: input.databaseName,
      shared_cluster_id: input.sharedClusterId,
    });
  }
}

main().catch((error: unknown) => {
  console.error('tenant migration failed', error);
  process.exit(1);
});
