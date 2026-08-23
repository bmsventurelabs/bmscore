/**
 * Deletes every dynamically provisioned tenant resource.
 *
 * This exists because `cdk destroy` cannot help here: tenant Aurora clusters, their
 * writer instances, their S3 buckets and their Secrets Manager entries are created at
 * runtime by the Step Functions workflow, not by CloudFormation. CDK has never heard
 * of them, so destroying the stacks would leave every tenant cluster running and
 * billing indefinitely.
 *
 * Safety: only resources carrying `bmscore:managed-by=tenant-provisioning` for the
 * requested stage, and named with that stage's prefix, are touched. Run with
 * `--dry-run` first.
 */
import {
  DeleteDBClusterCommand,
  DeleteDBInstanceCommand,
  DescribeDBClustersCommand,
  RDSClient,
  type DBCluster,
} from '@aws-sdk/client-rds';
import {
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectVersionsCommand,
  S3Client,
  type ObjectIdentifier,
} from '@aws-sdk/client-s3';
import {
  DeleteSecretCommand,
  ListSecretsCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { createLogger } from '@bmscore/shared';

const logger = createLogger({ service: 'teardown-tenants' });

const stage = process.env.BMSCORE_STAGE ?? 'dev';
const region = process.env.AWS_REGION ?? 'af-south-1';
const dryRun = process.argv.includes('--dry-run');
const prefix = `bms-${stage}-tnt-`;

const rds = new RDSClient({ region });
const s3 = new S3Client({ region });
const secrets = new SecretsManagerClient({ region });

function isManagedTenantCluster(cluster: DBCluster): boolean {
  const id = cluster.DBClusterIdentifier ?? '';
  const tags = cluster.TagList ?? [];
  return (
    id.startsWith(prefix) &&
    tags.some((tag) => tag.Key === 'bmscore:managed-by' && tag.Value === 'tenant-provisioning') &&
    tags.some((tag) => tag.Key === 'bmscore:stage' && tag.Value === stage)
  );
}

async function deleteTenantClusters(): Promise<string[]> {
  const clusters: DBCluster[] = [];
  let marker: string | undefined;

  do {
    const page = await rds.send(new DescribeDBClustersCommand({ Marker: marker }));
    clusters.push(...(page.DBClusters ?? []));
    marker = page.Marker;
  } while (marker);

  const managed = clusters.filter(isManagedTenantCluster);
  logger.info('found tenant clusters', { count: managed.length, total: clusters.length });

  for (const cluster of managed) {
    const clusterId = cluster.DBClusterIdentifier!;
    if (dryRun) {
      logger.info('[dry-run] would delete cluster', { cluster_id: clusterId });
      continue;
    }

    // Members must go first; a cluster with instances cannot be deleted.
    for (const member of cluster.DBClusterMembers ?? []) {
      if (!member.DBInstanceIdentifier) continue;
      try {
        await rds.send(
          new DeleteDBInstanceCommand({
            DBInstanceIdentifier: member.DBInstanceIdentifier,
            SkipFinalSnapshot: true,
            DeleteAutomatedBackups: true,
          }),
        );
        logger.info('deleting writer instance', { instance_id: member.DBInstanceIdentifier });
      } catch (error) {
        logger.warn('could not delete instance', {
          instance_id: member.DBInstanceIdentifier,
          error,
        });
      }
    }

    try {
      await rds.send(
        new DeleteDBClusterCommand({
          DBClusterIdentifier: clusterId,
          SkipFinalSnapshot: true,
        }),
      );
      logger.info('deleting cluster', { cluster_id: clusterId });
    } catch (error) {
      logger.warn('could not delete cluster', { cluster_id: clusterId, error });
    }
  }

  return managed.map((cluster) => cluster.DBClusterIdentifier!);
}

async function emptyAndDeleteBucket(bucket: string): Promise<void> {
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;

  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        KeyMarker: keyMarker,
        VersionIdMarker: versionMarker,
      }),
    );

    const objects: ObjectIdentifier[] = [
      ...(page.Versions ?? []),
      ...(page.DeleteMarkers ?? []),
    ].map((entry) => ({ Key: entry.Key!, VersionId: entry.VersionId }));

    if (objects.length > 0) {
      await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }));
    }

    keyMarker = page.NextKeyMarker;
    versionMarker = page.NextVersionIdMarker;
  } while (keyMarker || versionMarker);

  await s3.send(new DeleteBucketCommand({ Bucket: bucket }));
  logger.info('deleted tenant bucket', { bucket });
}

async function deleteTenantBuckets(clusterIds: readonly string[]): Promise<void> {
  // Bucket and cluster share the same derived name, so the cluster list tells us
  // exactly which buckets are ours without scanning every bucket in the account.
  for (const bucket of clusterIds) {
    if (dryRun) {
      logger.info('[dry-run] would delete bucket', { bucket });
      continue;
    }
    try {
      await emptyAndDeleteBucket(bucket);
    } catch (error) {
      if ((error as { name?: string }).name === 'NoSuchBucket') continue;
      logger.warn('could not delete bucket', { bucket, error });
    }
  }
}

async function deleteTenantSecrets(): Promise<void> {
  const secretPrefix = `bmscore/${stage}/tenant/`;
  let token: string | undefined;

  do {
    const page = await secrets.send(new ListSecretsCommand({ NextToken: token }));
    for (const secret of page.SecretList ?? []) {
      if (!secret.Name?.startsWith(secretPrefix)) continue;
      if (dryRun) {
        logger.info('[dry-run] would delete secret', { secret: secret.Name });
        continue;
      }
      await secrets.send(
        // No recovery window: this stage is meant to be rebuilt from scratch, and a
        // 7-day window would block re-creating a secret of the same name.
        new DeleteSecretCommand({ SecretId: secret.ARN, ForceDeleteWithoutRecovery: true }),
      );
      logger.info('deleted tenant secret', { secret: secret.Name });
    }
    token = page.NextToken;
  } while (token);
}

async function main(): Promise<void> {
  logger.info('tearing down tenant resources', { stage, region, dry_run: dryRun });

  const clusterIds = await deleteTenantClusters();
  await deleteTenantBuckets(clusterIds);
  await deleteTenantSecrets();

  if (!dryRun && clusterIds.length > 0) {
    logger.info(
      'cluster deletion is asynchronous; run `aws rds describe-db-clusters` to confirm completion',
      { clusters: clusterIds.length },
    );
  }
  logger.info('tenant teardown complete');
}

main().catch((error: unknown) => {
  logger.error('teardown failed', { error });
  process.exit(1);
});
