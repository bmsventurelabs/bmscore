/**
 * Bootstraps the Aurora cluster that hosts every tenant on a shared plan.
 *
 * A script rather than a state machine, and deliberately so. plan.md line 2034 requires
 * *tenant* infrastructure to be created by the platform at runtime, because tenants come
 * and go and must never require a deploy. The shared cluster is the opposite: it is
 * created once, long before the tenants that will live on it, and outlives all of them.
 * Nothing about it needs to happen on a request path, so nothing about it needs Step
 * Functions.
 *
 * Nor is it CDK: `cdk destroy` would take it — and every trial tenant's data — with the
 * stacks, which is exactly the failure mode `infra:down` exists to prevent for tenant
 * clusters. It is tagged `bmscore:managed-by=shared-cluster-bootstrap` rather than
 * `tenant-provisioning` precisely so that `teardown-tenants.ts` does not match it.
 *
 *   BMSCORE_STAGE=dev pnpm shared-cluster:up
 *   BMSCORE_STAGE=dev pnpm shared-cluster:up --dry-run
 *
 * Idempotent: re-running finds the cluster it created last time and converges, the same
 * property the provisioning workflow has and for the same reason.
 */
import {
  CreateDBClusterCommand,
  CreateDBInstanceCommand,
  DescribeDBClustersCommand,
  DescribeOrderableDBInstanceOptionsCommand,
  DBClusterAlreadyExistsFault,
  DBInstanceAlreadyExistsFault,
  RDSClient,
  type DBCluster,
} from '@aws-sdk/client-rds';
import { DescribeSecurityGroupsCommand, EC2Client } from '@aws-sdk/client-ec2';
import {
  ControlPlane,
  DEFAULT_SHARED_CLUSTER_ID,
  type CapacityPolicy,
  type SharedCluster,
} from '@bmscore/control-plane';
import {
  createLogger,
  sharedClusterIdentifier,
  sharedClusterResourceTags,
  sharedClusterWriterIdentifier,
} from '@bmscore/shared';

const logger = createLogger({ service: 'provision-shared-cluster' });

const stage = process.env.BMSCORE_STAGE ?? 'dev';
const region = process.env.AWS_REGION ?? 'af-south-1';
const sharedClusterId = process.env.SHARED_CLUSTER_ID ?? DEFAULT_SHARED_CLUSTER_ID;
const dryRun = process.argv.includes('--dry-run');

/**
 * Capacity for the shared cluster as a whole, not for any tenant on it.
 *
 * `standard` rather than `economy`: economy allows minCapacity 0 so an idle *dedicated*
 * tenant can auto-pause and stop billing, which is the whole point of that tier. A
 * shared cluster is only idle when every tenant on it is idle, and paying the cold-start
 * latency of a resumed cluster is a much worse trade when it is charged to all of them
 * at once.
 *
 * Still a placeholder, exactly like the values in `infra/cdk/lib/capacity-policies.ts`
 * that plan.md line 455 forbids inventing before load testing.
 */
const CAPACITY_POLICY: CapacityPolicy =
  (process.env.SHARED_CLUSTER_CAPACITY_POLICY as CapacityPolicy | undefined) ?? 'standard';

const CAPACITY_RANGE: Record<CapacityPolicy, { min: number; max: number }> = {
  economy: { min: 0, max: 4 },
  standard: { min: 0.5, max: 16 },
  enterprise: { min: 2, max: 64 },
};

const SUBNET_GROUP = process.env.SHARED_CLUSTER_SUBNET_GROUP ?? `bmscore-${stage}-tenant`;

/**
 * The security group that lets the application reach a tenant database.
 *
 * Derived by convention, like the subnet group above, rather than left to an optional
 * environment variable. It was optional, and the consequence was silent: RDS falls back
 * to the VPC's *default* security group, which allows nothing from the ECS tasks, so the
 * cluster came up healthy and unreachable. Every shared tenant then hung in
 * `provisioning` until its migration task timed out — with no error naming the cause,
 * because a TCP connection that never completes has nothing to report.
 *
 * `NetworkStack` names this group, and `TenantProvisioningStack` attaches it to every
 * dedicated cluster. A shared cluster needs exactly the same reachability.
 */
const SECURITY_GROUP_NAME =
  process.env.SHARED_CLUSTER_SECURITY_GROUP_NAME ?? `bmscore-${stage}-tenant-db`;

const rds = new RDSClient({ region });
const ec2 = new EC2Client({ region });

/** Resolves the tenant database security group by name, failing loudly if absent. */
async function resolveSecurityGroupId(): Promise<string> {
  if (process.env.SHARED_CLUSTER_SECURITY_GROUP_ID) {
    return process.env.SHARED_CLUSTER_SECURITY_GROUP_ID;
  }

  const found = await ec2.send(
    new DescribeSecurityGroupsCommand({
      Filters: [{ Name: 'group-name', Values: [SECURITY_GROUP_NAME] }],
    }),
  );

  const id = found.SecurityGroups?.[0]?.GroupId;
  if (!id) {
    throw new Error(
      `No security group named ${SECURITY_GROUP_NAME} in ${region}. ` +
        'Deploy the network stack first (pnpm infra:up), or set ' +
        'SHARED_CLUSTER_SECURITY_GROUP_ID explicitly.\n' +
        'Without it RDS would attach the VPC default group and the cluster would be ' +
        'unreachable from the application.',
    );
  }
  return id;
}

/**
 * Discovers a usable engine version rather than pinning one.
 *
 * The same rule as tenant provisioning (plan.md lines 431-441): what `af-south-1`
 * offers for `db.serverless` moves, and a version hard-coded when this script was
 * written would already be wrong.
 */
async function discoverEngineVersion(): Promise<string> {
  if (process.env.AURORA_ENGINE_VERSION) return process.env.AURORA_ENGINE_VERSION;

  const versions: string[] = [];
  let marker: string | undefined;

  do {
    const page = await rds.send(
      new DescribeOrderableDBInstanceOptionsCommand({
        Engine: 'aurora-postgresql',
        DBInstanceClass: 'db.serverless',
        Marker: marker,
      }),
    );
    for (const option of page.OrderableDBInstanceOptions ?? []) {
      if (option.EngineVersion) versions.push(option.EngineVersion);
    }
    marker = page.Marker;
  } while (marker);

  if (versions.length === 0) {
    throw new Error(`No db.serverless-capable aurora-postgresql version found in ${region}`);
  }

  // Highest by numeric component, not lexical: "18.4" must beat "9.6".
  const newest = versions.sort((a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
      if (diff !== 0) return diff;
    }
    return 0;
  })[0];

  if (!newest) throw new Error('Engine version discovery produced no usable version');
  return newest;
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

async function waitUntilAvailable(identifier: string): Promise<DBCluster> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const cluster = await describeCluster(identifier);
    if (cluster?.Status === 'available') return cluster;
    logger.info('waiting for shared cluster to become available', {
      status: cluster?.Status ?? 'unknown',
      attempt,
    });
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
  throw new Error(`Shared cluster ${identifier} did not become available in time`);
}

async function main(): Promise<void> {
  const clusterIdentifier = sharedClusterIdentifier(stage, sharedClusterId);
  const writerIdentifier = sharedClusterWriterIdentifier(stage, sharedClusterId);
  const tags = Object.entries(sharedClusterResourceTags(stage, sharedClusterId)).map(
    ([Key, Value]) => ({ Key, Value }),
  );
  const capacity = CAPACITY_RANGE[CAPACITY_POLICY];

  if (dryRun) {
    logger.info('dry run: would create shared cluster', {
      cluster_identifier: clusterIdentifier,
      writer_identifier: writerIdentifier,
      capacity_policy: CAPACITY_POLICY,
      region,
      subnet_group: SUBNET_GROUP,
      // Resolved even on a dry run: an unreachable security group is the one mistake
      // that produces a healthy-looking cluster nothing can connect to.
      security_group_id: await resolveSecurityGroupId(),
    });
    return;
  }

  const engineVersion = await discoverEngineVersion();
  logger.info('discovered engine version', { engine_version: engineVersion });

  const securityGroupId = await resolveSecurityGroupId();
  logger.info('resolved tenant database security group', {
    security_group: SECURITY_GROUP_NAME,
    security_group_id: securityGroupId,
  });

  try {
    await rds.send(
      new CreateDBClusterCommand({
        DBClusterIdentifier: clusterIdentifier,
        Engine: 'aurora-postgresql',
        EngineVersion: engineVersion,
        // No `DatabaseName`. A dedicated cluster is created with its one tenant's
        // database; a shared cluster starts empty and gains one database per tenant as
        // `provision-database.ts` creates them.
        ManageMasterUserPassword: true,
        MasterUsername: 'bmscore_master',
        ServerlessV2ScalingConfiguration: {
          MinCapacity: capacity.min,
          MaxCapacity: capacity.max,
        },
        DBSubnetGroupName: SUBNET_GROUP,
        Port: 5432,
        VpcSecurityGroupIds: [securityGroupId],
        StorageEncrypted: true,
        KmsKeyId: 'alias/aws/rds',
        MasterUserSecretKmsKeyId: 'alias/aws/secretsmanager',
        // Never 1 day, whatever the stage. A shared cluster holds many tenants, so the
        // blast radius of losing it is every one of them — this is the one place the
        // ephemeral-stage shortcut is not worth taking.
        //
        // Fourteen days matches the dedicated path, and the reason to keep them equal is
        // sharper here than there: a tenant can move between shared and dedicated
        // clusters, so a shorter window on one side would mean an upgrade quietly
        // shortened a customer's recovery window.
        BackupRetentionPeriod: 14,
        // So a snapshot of this cluster still says which stage and which shared cluster
        // it came from. Restores are cold-path work done under pressure.
        CopyTagsToSnapshot: true,
        DeletionProtection: stage !== 'dev',
        EnableCloudwatchLogsExports: ['postgresql'],
        Tags: tags,
      }),
    );
    logger.info('created shared Aurora cluster', { cluster_identifier: clusterIdentifier });
  } catch (error) {
    if (!(error instanceof DBClusterAlreadyExistsFault)) throw error;
    logger.info('shared cluster already exists, converging', {
      cluster_identifier: clusterIdentifier,
    });
  }

  try {
    await rds.send(
      new CreateDBInstanceCommand({
        DBInstanceIdentifier: writerIdentifier,
        DBClusterIdentifier: clusterIdentifier,
        DBInstanceClass: 'db.serverless',
        Engine: 'aurora-postgresql',
        PubliclyAccessible: false,
        // Matches the dedicated path. A shared cluster needs this more, not less: its
        // load is the sum of many tenants, so "which statement is expensive" cannot be
        // inferred from the cluster's aggregate metrics alone.
        EnablePerformanceInsights: true,
        PerformanceInsightsRetentionPeriod: 7,
        Tags: tags,
      }),
    );
    logger.info('created shared cluster writer', { writer_identifier: writerIdentifier });
  } catch (error) {
    if (!(error instanceof DBInstanceAlreadyExistsFault)) throw error;
    logger.info('shared cluster writer already exists', { writer_identifier: writerIdentifier });
  }

  const cluster = await waitUntilAvailable(clusterIdentifier);

  const masterSecretArn = cluster.MasterUserSecret?.SecretArn;
  if (!cluster.Endpoint || !cluster.DBClusterArn || !masterSecretArn) {
    throw new Error('Shared cluster is available but reports no endpoint, ARN or master secret');
  }

  const now = new Date().toISOString();
  const controlPlane = ControlPlane.fromEnv();

  const row: SharedCluster = {
    shared_cluster_id: sharedClusterId,
    aws_region: region,
    cluster_identifier: clusterIdentifier,
    cluster_arn: cluster.DBClusterArn,
    // Host only; the port is its own field. Callers that need the registry's `host:port`
    // form assemble it, because the provisioning task needs the two apart.
    writer_endpoint: cluster.Endpoint,
    port: cluster.Port ?? 5432,
    master_secret_arn: masterSecretArn,
    engine_version: cluster.EngineVersion ?? engineVersion,
    capacity_policy: CAPACITY_POLICY,
    status: 'active',
    tenant_count: 0,
    created_at: now,
    updated_at: now,
  };

  // Re-running converges the connection details without resetting occupancy —
  // `tenant_count` belongs to the tenants already placed here, not to this run.
  const { tenant_count: _ignored, created_at: _created, ...convergeable } = row;

  await controlPlane.sharedClusters
    .create(row)
    .catch(() => controlPlane.sharedClusters.patch(sharedClusterId, convergeable));

  logger.info('shared cluster registered and ready for tenants', {
    shared_cluster_id: sharedClusterId,
    cluster_identifier: clusterIdentifier,
    endpoint: `${cluster.Endpoint}:${cluster.Port ?? 5432}`,
    engine_version: row.engine_version,
  });
}

main().catch((error: unknown) => {
  logger.error('shared cluster provisioning failed', { error });
  process.exit(1);
});
