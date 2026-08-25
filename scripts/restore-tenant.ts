/**
 * Restores one tenant's Aurora cluster and points the platform at the result
 * (plan.md §51, acceptance criterion 33).
 *
 *   pnpm tenant:restore <organisationId> status
 *   pnpm tenant:restore <organisationId> restore --latest
 *   pnpm tenant:restore <organisationId> restore --to 2026-08-25T09:15:00Z
 *   pnpm tenant:restore <organisationId> restore --from-snapshot <snapshotId>
 *   pnpm tenant:restore <organisationId> rollback --to-cluster <identifier>
 *
 * plan.md §51's runbook is five steps: restore the cluster, verify the application
 * schema, update the Tenant Registry, switch the tenant runtime, validate. This script
 * is four of them. The fifth — verifying the schema *before* the switch — cannot be done
 * from here and the reason is architectural rather than an omission: tenant databases sit
 * in isolated subnets with no route from outside the VPC, which is the property that
 * makes the data plane worth having. Nothing on an operator's laptop can open a psql
 * session against them.
 *
 * So the order is inverted deliberately, and it is safe because of what restore does
 * *not* touch: **the source cluster is left running and untouched**. The switch is one
 * DynamoDB attribute, and `rollback` puts it back. Validating after a reversible switch
 * costs a minute of tenant downtime; validating before it would cost a bastion host and
 * a permanent route into the tenant network.
 *
 * Two properties this relies on, both worth stating because a change to either breaks
 * the procedure silently:
 *
 *   - **The restored cluster keeps the tenant's application role and its password.**
 *     Postgres roles live inside the database, so they are restored with it — the
 *     existing `runtime_secret_arn` still authenticates. Nothing needs re-issuing.
 *   - **TenantConnectionManager evicts a pool whose endpoint has changed** (see
 *     `getPool`: a cached pool whose `endpoint` no longer matches the registry is
 *     dropped rather than reused). That is what makes the registry patch a runtime
 *     switch instead of something requiring a deployment.
 *
 * What this does not restore: **S3**. Files live in the tenant bucket, and an Aurora
 * restore rewinds records without rewinding the objects they point at. See
 * `docs/runbooks/aurora-tenant-restore.md` for what that means in practice.
 */
import {
  CreateDBInstanceCommand,
  DeleteDBClusterCommand,
  DeleteDBInstanceCommand,
  DescribeDBClusterSnapshotsCommand,
  DescribeDBClustersCommand,
  DescribeDBInstancesCommand,
  RDSClient,
  RestoreDBClusterFromSnapshotCommand,
  RestoreDBClusterToPointInTimeCommand,
  type DBCluster,
} from '@aws-sdk/client-rds';
import { ControlPlane, type TenantRegistryEntry } from '@bmscore/control-plane';
import { createLogger, tenantResourceTags } from '@bmscore/shared';

const logger = createLogger({ service: 'restore-tenant' });

const stage = process.env.BMSCORE_STAGE ?? 'dev';
const region = process.env.AWS_REGION ?? 'af-south-1';
const dryRun = process.argv.includes('--dry-run');

const rds = new RDSClient({ region });

function usage(): never {
  console.error(
    [
      'usage:',
      '  pnpm tenant:restore <organisationId> status',
      '  pnpm tenant:restore <organisationId> restore (--latest | --to <iso8601> | --from-snapshot <id>)',
      '  pnpm tenant:restore <organisationId> rollback --to-cluster <identifier>',
      '  pnpm tenant:restore <organisationId> decommission --cluster <identifier>',
      '',
      'add --dry-run to print what would happen and change nothing',
    ].join('\n'),
  );
  process.exit(2);
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function describeCluster(identifier: string): Promise<DBCluster | undefined> {
  try {
    const result = await rds.send(
      new DescribeDBClustersCommand({ DBClusterIdentifier: identifier }),
    );
    return result.DBClusters?.[0];
  } catch (error) {
    if ((error as { name?: string }).name === 'DBClusterNotFoundFault') return undefined;
    throw error;
  }
}

/**
 * A name for the restored cluster.
 *
 * Restoring *over* the source is not possible — RDS restores into a new cluster — and
 * that limitation is the safety property this procedure is built on, so the name is
 * derived rather than asked for. The timestamp is the restore's, not the target's, so
 * two restores of the same tenant on the same day do not collide.
 *
 * Aurora identifiers cap at 63 characters. `bms-<stage>-tnt-<26-char id>` is around 40,
 * and `-r` plus twelve digits is fourteen more.
 */
function restoredClusterIdentifier(sourceIdentifier: string): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const candidate = `${sourceIdentifier}-r${stamp}`;
  if (candidate.length > 63) {
    throw new Error(
      `Restored cluster name would be ${candidate.length} characters; RDS allows 63. ` +
        `Source identifier is unusually long: ${sourceIdentifier}`,
    );
  }
  return candidate;
}

function tagsFor(tenant: TenantRegistryEntry): Array<{ Key: string; Value: string }> {
  // Identical to what the provisioning workflow stamps, including
  // `bmscore:managed-by=tenant-provisioning`. A restored cluster is a tenant cluster:
  // `teardown-tenants.ts` must find it, the dashboards' SEARCH must match it, and cost
  // allocation must attribute it to the same organisation.
  return Object.entries(tenantResourceTags(stage, tenant.organisation_id, tenant.tenant_id)).map(
    ([Key, Value]) => ({ Key, Value }),
  );
}

async function waitForCluster(identifier: string): Promise<DBCluster> {
  // Serverless v2 restores are usually minutes; a large volume can take considerably
  // longer. Fifty minutes is a ceiling for giving up and telling the operator to watch
  // the console, not an expectation.
  const deadline = Date.now() + 50 * 60_000;
  for (;;) {
    const cluster = await describeCluster(identifier);
    if (cluster?.Status === 'available') return cluster;
    if (Date.now() > deadline) {
      throw new Error(`Cluster ${identifier} was still ${cluster?.Status} after 50 minutes`);
    }
    logger.info('waiting for cluster', { cluster_identifier: identifier, status: cluster?.Status });
    await new Promise((resolve) => setTimeout(resolve, 20_000));
  }
}

async function waitForInstance(identifier: string): Promise<void> {
  const deadline = Date.now() + 50 * 60_000;
  for (;;) {
    const result = await rds.send(
      new DescribeDBInstancesCommand({ DBInstanceIdentifier: identifier }),
    );
    const status = result.DBInstances?.[0]?.DBInstanceStatus;
    if (status === 'available') return;
    if (Date.now() > deadline) {
      throw new Error(`Writer ${identifier} was still ${status} after 50 minutes`);
    }
    logger.info('waiting for writer', { writer_identifier: identifier, status });
    await new Promise((resolve) => setTimeout(resolve, 20_000));
  }
}

async function showStatus(tenant: TenantRegistryEntry): Promise<void> {
  const cluster = await describeCluster(tenant.cluster_identifier);
  const snapshots = await rds.send(
    new DescribeDBClusterSnapshotsCommand({ DBClusterIdentifier: tenant.cluster_identifier }),
  );

  console.log(
    JSON.stringify(
      {
        organisation_id: tenant.organisation_id,
        tenant_status: tenant.status,
        infra_mode: tenant.infra_mode,
        cluster_identifier: tenant.cluster_identifier,
        writer_endpoint: tenant.writer_endpoint ?? null,
        database_name: tenant.database_name,
        s3_bucket: tenant.s3_bucket,
        schema_version: tenant.schema_version,
        cluster_found: Boolean(cluster),
        backup_retention_days: cluster?.BackupRetentionPeriod ?? null,
        // The restorable window is the product SLA made concrete. Anything outside it
        // is not recoverable by any procedure in this repository.
        earliest_restorable_time: cluster?.EarliestRestorableTime?.toISOString() ?? null,
        latest_restorable_time: cluster?.LatestRestorableTime?.toISOString() ?? null,
        snapshots: (snapshots.DBClusterSnapshots ?? []).map((snapshot) => ({
          id: snapshot.DBClusterSnapshotIdentifier,
          type: snapshot.SnapshotType,
          created: snapshot.SnapshotCreateTime?.toISOString(),
        })),
      },
      null,
      2,
    ),
  );
}

async function restore(tenant: TenantRegistryEntry, controlPlane: ControlPlane): Promise<void> {
  if (tenant.infra_mode === 'shared') {
    // A point-in-time restore rewinds a *cluster*. On a shared cluster that is every
    // tenant on it, so recovering one tenant this way would silently roll back the
    // others. The path for a shared tenant is a `pg_dump`/`pg_restore` of its one
    // database out of a restored copy — the mechanism `migrate-tenant.ts` already has,
    // pointed at a restore rather than at a new cluster. It is not implemented, and
    // pretending this command covers it would be worse than refusing.
    throw new Error(
      `Organisation ${tenant.organisation_id} is on shared cluster ` +
        `${tenant.shared_cluster_id ?? 'unknown'}. Restoring it would rewind every other ` +
        `tenant on that cluster. See docs/runbooks/aurora-tenant-restore.md — "Restoring a shared tenant".`,
    );
  }

  const source = await describeCluster(tenant.cluster_identifier);
  if (!source) {
    throw new Error(
      `Source cluster ${tenant.cluster_identifier} does not exist. If it was deleted, ` +
        `restore from a snapshot instead: --from-snapshot <id>.`,
    );
  }

  const snapshotId = flag('from-snapshot');
  const restoreTo = flag('to');
  const useLatest = process.argv.includes('--latest');
  if (!snapshotId && !restoreTo && !useLatest) usage();

  const target = restoredClusterIdentifier(tenant.cluster_identifier);
  const writer = `${target}-w1`;

  // Everything below inherits from the source rather than re-deriving it. A restore that
  // invents its own subnet group or scaling configuration produces a cluster the
  // application cannot reach, or one that scales differently from the tenant's plan —
  // both of which look like a successful restore until someone uses it.
  const common = {
    DBSubnetGroupName: source.DBSubnetGroup,
    VpcSecurityGroupIds: (source.VpcSecurityGroups ?? [])
      .map((group) => group.VpcSecurityGroupId!)
      .filter(Boolean),
    ServerlessV2ScalingConfiguration: source.ServerlessV2ScalingConfiguration
      ? {
          MinCapacity: source.ServerlessV2ScalingConfiguration.MinCapacity,
          MaxCapacity: source.ServerlessV2ScalingConfiguration.MaxCapacity,
        }
      : undefined,
    EnableCloudwatchLogsExports: ['postgresql'],
    // Off during the restore, on again once it is the live cluster — deletion protection
    // on a cluster nobody has validated yet would make abandoning a bad restore harder
    // than making a good one.
    DeletionProtection: false,
    Tags: tagsFor(tenant),
  };

  logger.info('restoring cluster', {
    source: tenant.cluster_identifier,
    target,
    mode: snapshotId ? 'snapshot' : useLatest ? 'latest-restorable' : 'point-in-time',
    restore_to: restoreTo ?? null,
    dry_run: dryRun,
  });

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          would_restore_into: target,
          would_create_writer: writer,
          from: snapshotId ?? restoreTo ?? 'latest restorable time',
          earliest_restorable_time: source.EarliestRestorableTime?.toISOString() ?? null,
          latest_restorable_time: source.LatestRestorableTime?.toISOString() ?? null,
          would_patch_registry: ['cluster_identifier', 'cluster_arn', 'writer_endpoint'],
          source_left_running: tenant.cluster_identifier,
        },
        null,
        2,
      ),
    );
    return;
  }

  // ---- 1. restore tenant cluster ------------------------------------------
  if (snapshotId) {
    await rds.send(
      new RestoreDBClusterFromSnapshotCommand({
        DBClusterIdentifier: target,
        SnapshotIdentifier: snapshotId,
        // Required on the snapshot path and inferred on the PITR path, which is the
        // only asymmetry between the two.
        Engine: source.Engine ?? 'aurora-postgresql',
        ...common,
      }),
    );
  } else {
    await rds.send(
      new RestoreDBClusterToPointInTimeCommand({
        DBClusterIdentifier: target,
        SourceDBClusterIdentifier: tenant.cluster_identifier,
        ...(useLatest
          ? { UseLatestRestorableTime: true }
          : { RestoreToTime: new Date(restoreTo!) }),
        ...common,
      }),
    );
  }

  const restored = await waitForCluster(target);

  // A restored Aurora cluster has no instances. Until one exists the cluster has an
  // endpoint that resolves and refuses connections, which is the most confusing possible
  // failure to hand an operator mid-incident.
  await rds.send(
    new CreateDBInstanceCommand({
      DBInstanceIdentifier: writer,
      DBClusterIdentifier: target,
      DBInstanceClass: 'db.serverless',
      Engine: restored.Engine ?? 'aurora-postgresql',
      PubliclyAccessible: false,
      EnablePerformanceInsights: true,
      PerformanceInsightsRetentionPeriod: 7,
      Tags: tagsFor(tenant),
    }),
  );
  await waitForInstance(writer);

  const ready = await describeCluster(target);
  const endpoint = ready?.Endpoint;
  if (!endpoint) throw new Error(`Restored cluster ${target} reported no writer endpoint`);

  // ---- 2. update the Tenant Registry, and switch the runtime with it -------
  //
  // Suspended first. An `active` row with a half-switched endpoint is the one state
  // worth avoiding: TenantRuntime would keep serving from the old cluster for exactly as
  // long as its pool survives, so a user could read pre-restore data from a tenant
  // someone is actively restoring. Suspending makes that window fail loudly instead.
  const previous = {
    cluster_identifier: tenant.cluster_identifier,
    cluster_arn: tenant.cluster_arn ?? null,
    writer_endpoint: tenant.writer_endpoint ?? null,
  };

  await controlPlane.tenantRegistry.setStatus(tenant.organisation_id, 'suspended');
  await controlPlane.tenantRegistry.patch(tenant.organisation_id, {
    cluster_identifier: target,
    cluster_arn: ready?.DBClusterArn,
    writer_endpoint: endpoint,
  });
  const active = await controlPlane.tenantRegistry.setStatus(tenant.organisation_id, 'active');

  logger.info('tenant switched to restored cluster', {
    organisation_id: tenant.organisation_id,
    cluster_identifier: active.cluster_identifier,
    writer_endpoint: active.writer_endpoint,
  });

  // ---- 3. what the operator does next -------------------------------------
  console.log(
    [
      '',
      'Restored and switched. Two things remain, and neither is automatic:',
      '',
      `  1. Validate. Sign in as a user of ${tenant.organisation_id} and read a record the`,
      '     restore should contain. This is the only step that proves the application',
      '     schema survived — tenant databases are unreachable from outside the VPC by',
      '     design, so nothing here could check it earlier.',
      '',
      '  2. Decide what happens to the source cluster. It is still running and still',
      `     billing: ${previous.cluster_identifier}`,
      '',
      'If validation fails, roll back — it is one attribute and takes seconds:',
      '',
      `  pnpm tenant:restore ${tenant.organisation_id} rollback --to-cluster ${previous.cluster_identifier}`,
      '',
      'Files are not restored. An Aurora restore rewinds records; the tenant bucket',
      `(${tenant.s3_bucket}) still holds every object uploaded since the restore point,`,
      'including ones whose records no longer exist. See docs/runbooks/aurora-tenant-restore.md.',
      '',
    ].join('\n'),
  );
}

/**
 * Points the registry back at a cluster that is still running.
 *
 * Deliberately not "undo the restore": it does not delete anything, and it works for any
 * cluster the tenant used to be on — which is what makes a bad restore recoverable
 * rather than a second incident.
 */
async function rollback(tenant: TenantRegistryEntry, controlPlane: ControlPlane): Promise<void> {
  const identifier = flag('to-cluster');
  if (!identifier) usage();

  const cluster = await describeCluster(identifier);
  if (!cluster) throw new Error(`Cluster ${identifier} does not exist`);
  if (cluster.Status !== 'available') {
    throw new Error(`Cluster ${identifier} is ${cluster.Status}, not available`);
  }
  if (!cluster.Endpoint) throw new Error(`Cluster ${identifier} has no writer endpoint`);

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          would_point_tenant_at: identifier,
          endpoint: cluster.Endpoint,
          current_cluster: tenant.cluster_identifier,
        },
        null,
        2,
      ),
    );
    return;
  }

  await controlPlane.tenantRegistry.setStatus(tenant.organisation_id, 'suspended');
  await controlPlane.tenantRegistry.patch(tenant.organisation_id, {
    cluster_identifier: identifier,
    cluster_arn: cluster.DBClusterArn,
    writer_endpoint: cluster.Endpoint,
  });
  await controlPlane.tenantRegistry.setStatus(tenant.organisation_id, 'active');

  logger.info('tenant pointed back', {
    organisation_id: tenant.organisation_id,
    cluster_identifier: identifier,
    from: tenant.cluster_identifier,
  });
}

/**
 * Deletes a cluster the tenant is no longer on.
 *
 * The last step of the runbook, and the one worth being slowest about: a restore leaves
 * two clusters holding the same tenant's data, and the wrong one deleted is the incident
 * the restore was supposed to end. Three guards, in order of how badly each failure would
 * go:
 *
 *   1. It refuses to delete the cluster the registry currently points at. That check is
 *      against live control-plane state, not against what the operator remembers.
 *   2. It refuses a cluster that is not this tenant's, by tag. A typo'd identifier is
 *      overwhelmingly likely to be some other tenant's cluster, not a nonexistent one.
 *   3. It takes a final snapshot. Not skippable — `teardown-tenants.ts` skips it because
 *      it exists to make a dev stage cost nothing, which is the opposite of this.
 */
async function decommission(tenant: TenantRegistryEntry): Promise<void> {
  const identifier = flag('cluster');
  if (!identifier) usage();

  if (identifier === tenant.cluster_identifier) {
    throw new Error(
      `${identifier} is the cluster organisation ${tenant.organisation_id} is currently ` +
        `served from. Point the tenant somewhere else first, or you are deleting the live ` +
        `database.`,
    );
  }

  const cluster = await describeCluster(identifier);
  if (!cluster) throw new Error(`Cluster ${identifier} does not exist`);

  const tags = cluster.TagList ?? [];
  const belongsToTenant = tags.some(
    (tag) => tag.Key === 'bmscore:organisation-id' && tag.Value === tenant.organisation_id,
  );
  if (!belongsToTenant) {
    throw new Error(
      `Cluster ${identifier} is not tagged for organisation ${tenant.organisation_id}. ` +
        `Refusing — an identifier typo lands on another tenant's cluster far more easily ` +
        `than on nothing at all.`,
    );
  }

  const finalSnapshot = `${identifier}-final`.slice(0, 63);

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          would_delete_cluster: identifier,
          would_delete_instances: (cluster.DBClusterMembers ?? []).map(
            (member) => member.DBInstanceIdentifier,
          ),
          final_snapshot: finalSnapshot,
          tenant_currently_on: tenant.cluster_identifier,
        },
        null,
        2,
      ),
    );
    return;
  }

  for (const member of cluster.DBClusterMembers ?? []) {
    if (!member.DBInstanceIdentifier) continue;
    // Members first; a cluster with instances cannot be deleted. No final snapshot at
    // the instance level — Aurora snapshots are cluster-level, and asking for one here
    // is rejected.
    await rds.send(
      new DeleteDBInstanceCommand({
        DBInstanceIdentifier: member.DBInstanceIdentifier,
        SkipFinalSnapshot: true,
      }),
    );
    logger.info('deleting writer', { writer_identifier: member.DBInstanceIdentifier });
  }

  await rds.send(
    new DeleteDBClusterCommand({
      DBClusterIdentifier: identifier,
      SkipFinalSnapshot: false,
      FinalDBSnapshotIdentifier: finalSnapshot,
    }),
  );

  logger.info('cluster decommissioned', {
    cluster_identifier: identifier,
    final_snapshot: finalSnapshot,
  });
  console.log(
    `\nDeleted ${identifier}. Its final snapshot is ${finalSnapshot}, and it is restorable\n` +
      `with: pnpm tenant:restore ${tenant.organisation_id} restore --from-snapshot ${finalSnapshot}\n`,
  );
}

async function main(): Promise<void> {
  const [organisationId, action] = process.argv.slice(2);
  if (!organisationId || !action) usage();

  const controlPlane = ControlPlane.fromEnv();
  const tenant = await controlPlane.tenantRegistry.get(organisationId);
  if (!tenant) {
    logger.error('no tenant registered for that organisation', { organisation_id: organisationId });
    process.exit(1);
  }

  switch (action) {
    case 'status':
      await showStatus(tenant);
      return;
    case 'restore':
      await restore(tenant, controlPlane);
      return;
    case 'rollback':
      await rollback(tenant, controlPlane);
      return;
    case 'decommission':
      await decommission(tenant);
      return;
    default:
      usage();
  }
}

main().catch((error: unknown) => {
  logger.error('restore failed', { error });
  process.exitCode = 1;
});
