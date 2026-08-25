/**
 * Deletes the shared Aurora clusters for a stage.
 *
 * This is deliberately its own script, and deliberately guarded, because it is the one
 * teardown step that destroys data the design otherwise protects.
 *
 * `plan.md` F3 keeps a shared cluster out of both CDK and the provisioning workflow so
 * that `cdk destroy` cannot take every trial tenant's database with it. That reasoning
 * still holds — but it had a consequence nobody had hit until Phase 6 actually tore a
 * stage down: **`infra:down` cannot complete while a shared cluster exists.** The
 * cluster sits in the CDK-managed subnet group, so `TenantProvisioning` fails to delete:
 *
 *     Cannot delete the subnet group 'bmscore-dev-tenant' because at least one
 *     database instance: bms-dev-shr-default-w1 is still using it.
 *
 * A stage left half-destroyed keeps billing, which is the outcome `infra:down` exists to
 * prevent. So teardown now includes shared clusters — with the guard that the original
 * design was really protecting: an **ephemeral stage only**, unless explicitly forced.
 *
 *   pnpm exec tsx scripts/teardown-shared-clusters.ts --dry-run
 *   BMSCORE_STAGE=dev pnpm exec tsx scripts/teardown-shared-clusters.ts
 *   BMSCORE_STAGE=prod pnpm exec tsx scripts/teardown-shared-clusters.ts --force
 *
 * On a `dev` stage this is safe by construction: the control-plane tables are destroyed
 * in the same teardown, so the registry rows naming these databases are going anyway and
 * the databases would be orphaned whether or not they survived. On any other stage the
 * cluster holds live customer data and `--force` is required to say so out loud.
 */
import {
  DeleteDBClusterCommand,
  DeleteDBInstanceCommand,
  DescribeDBClustersCommand,
  RDSClient,
  type DBCluster,
} from '@aws-sdk/client-rds';
import { createLogger, optionalEnv } from '@bmscore/shared';

const logger = createLogger({ service: 'teardown-shared-clusters' });

const stage = optionalEnv('BMSCORE_STAGE', 'dev');
const region = optionalEnv('AWS_REGION', 'af-south-1');
const dryRun = process.argv.includes('--dry-run');
const force = process.argv.includes('--force');

/** Matches `provision-shared-cluster.ts`'s naming and tagging. */
const PREFIX = `bms-${stage}-shr-`;
const MANAGED_BY = 'shared-cluster-bootstrap';

const rds = new RDSClient({ region });

/**
 * The same guard `infra/cdk/lib/config.ts` uses for removal policies.
 *
 * A `dev` stage is built to be destroyed and rebuilt; anything else is not, and a shared
 * cluster on a real stage holds every trial and free tenant's data.
 */
const isEphemeral = stage === 'dev';

async function sharedClusters(): Promise<DBCluster[]> {
  const found: DBCluster[] = [];
  let marker: string | undefined;

  do {
    const page = await rds.send(new DescribeDBClustersCommand({ Marker: marker }));
    for (const cluster of page.DBClusters ?? []) {
      const id = cluster.DBClusterIdentifier ?? '';
      const managedBy = cluster.TagList?.find((t) => t.Key === 'bmscore:managed-by')?.Value;
      // Both conditions, as teardown-tenants.ts does: the name proves the stage, the tag
      // proves we created it. Neither alone is enough to delete a database on.
      if (id.startsWith(PREFIX) && managedBy === MANAGED_BY) found.push(cluster);
    }
    marker = page.Marker;
  } while (marker);

  return found;
}

async function deleteCluster(cluster: DBCluster): Promise<void> {
  const clusterId = cluster.DBClusterIdentifier!;

  for (const member of cluster.DBClusterMembers ?? []) {
    const instanceId = member.DBInstanceIdentifier!;
    if (dryRun) {
      logger.info('[dry-run] would delete shared cluster writer', { instance_id: instanceId });
      continue;
    }
    try {
      await rds.send(
        new DeleteDBInstanceCommand({
          DBInstanceIdentifier: instanceId,
          SkipFinalSnapshot: true,
        }),
      );
      logger.info('deleting shared cluster writer', { instance_id: instanceId });
    } catch (error) {
      // Already going, or already gone. Either is the state we want.
      if ((error as { name?: string }).name !== 'InvalidDBInstanceState') throw error;
      logger.info('shared cluster writer already deleting', { instance_id: instanceId });
    }
  }

  if (dryRun) {
    logger.info('[dry-run] would delete shared cluster', { cluster_id: clusterId });
    return;
  }

  try {
    await rds.send(
      new DeleteDBClusterCommand({
        DBClusterIdentifier: clusterId,
        SkipFinalSnapshot: true,
      }),
    );
    logger.info('deleting shared cluster', { cluster_id: clusterId });
  } catch (error) {
    if ((error as { name?: string }).name !== 'InvalidDBClusterStateFault') throw error;
    logger.info('shared cluster already deleting', { cluster_id: clusterId });
  }
}

/** Blocks until every cluster is gone, so `cdk destroy` does not race the subnet group. */
async function waitUntilGone(timeoutMs = 25 * 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const remaining = await sharedClusters();
    if (remaining.length === 0) return;

    if (Date.now() > deadline) {
      throw new Error(
        `Shared clusters still present after ${String(timeoutMs / 60_000)} minutes: ` +
          remaining.map((c) => c.DBClusterIdentifier).join(', '),
      );
    }

    logger.info('waiting for shared cluster deletion', { remaining: remaining.length });
    await new Promise((resolve) => setTimeout(resolve, 20_000));
  }
}

async function main(): Promise<void> {
  logger.info('tearing down shared clusters', { stage, region, dry_run: dryRun, force });

  const clusters = await sharedClusters();
  if (clusters.length === 0) {
    logger.info('no shared clusters for this stage');
    return;
  }

  if (!isEphemeral && !force) {
    throw new Error(
      `Refusing to delete ${String(clusters.length)} shared cluster(s) on stage "${stage}".\n` +
        'A shared cluster holds the database of every trial, free and starter tenant on\n' +
        'the stage. Only the `dev` stage is built to be destroyed and reseeded.\n' +
        'Pass --force if you genuinely mean to delete customer data.',
    );
  }

  logger.info('found shared clusters', {
    count: clusters.length,
    clusters: clusters.map((c) => c.DBClusterIdentifier),
  });

  for (const cluster of clusters) await deleteCluster(cluster);

  if (!dryRun) await waitUntilGone();
  logger.info('shared cluster teardown complete');
}

main().catch((error: unknown) => {
  logger.error('shared cluster teardown failed', { error });
  process.exit(1);
});
