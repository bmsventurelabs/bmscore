/**
 * The Aurora tenant restore drill (plan.md line 2588, acceptance criterion 33).
 *
 *   BMSCORE_API_URL=https://<distribution> BMSCORE_FIXTURE_SHARED=false \
 *     BMSCORE_FIXTURE_DEDICATED=true pnpm fixtures:live
 *   BMSCORE_API_URL=https://<distribution> pnpm verify:restore
 *
 * A restore that returns *some* data proves nothing — a cluster restored to five minutes
 * ago and a cluster restored to last Tuesday both come back healthy. What has to be
 * proven is that the restore landed on the **requested moment**, so this drill writes two
 * records either side of a chosen point in time and then requires the first to be present
 * and the second to be gone.
 *
 *   record R1 ──── restore point ──── record R2
 *      must survive                      must not
 *
 * It drives `pnpm tenant:restore` as a subprocess rather than importing its internals,
 * because the thing under test is the command an operator will actually type at 2am.
 *
 * Cost: one dedicated Aurora cluster for the fixture tenant, plus a second one for the
 * restore, both `standard` capacity and both removed by `pnpm infra:down`. Wall clock is
 * dominated by AWS: roughly ten minutes before a new cluster has any restorable window at
 * all, then twenty to forty for the restore itself.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DescribeDBClustersCommand, RDSClient } from '@aws-sdk/client-rds';
import { createLogger } from '@bmscore/shared';

const logger = createLogger({ service: 'verify-restore' });

const API_URL = process.env.BMSCORE_API_URL;
const stage = process.env.BMSCORE_STAGE ?? 'dev';
const region = process.env.AWS_REGION ?? 'af-south-1';

const rds = new RDSClient({ region });

interface Party {
  label: string;
  organisationId: string;
  accessToken: string;
  planKey: string;
}

interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

const checks: Check[] = [];

function record(name: string, passed: boolean, detail: string): void {
  checks.push({ name, passed, detail });
  console.log(`${passed ? '  ✅' : '  ❌'} ${name}\n     ${detail}`);
}

async function call(
  party: Party,
  path_: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${API_URL}${path_}`, {
    ...init,
    headers: {
      authorization: `Bearer ${party.accessToken}`,
      'content-type': 'application/json',
      ...init.headers,
    },
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as never) : {} };
}

/**
 * The dedicated fixture tenant.
 *
 * Dedicated is not a preference here, it is the only thing this drill can operate on: a
 * point-in-time restore rewinds a whole cluster, so running it against a shared tenant
 * would roll back that tenant's neighbours. `tenant:restore` refuses, and so does this.
 */
function dedicatedParty(): Party {
  const file = path.resolve('.bmscore', 'live-fixtures.json');
  let fixtures: { parties: Party[] };
  try {
    fixtures = JSON.parse(readFileSync(file, 'utf8')) as { parties: Party[] };
  } catch {
    throw new Error(
      `No ${file}. Run: BMSCORE_FIXTURE_SHARED=false BMSCORE_FIXTURE_DEDICATED=true pnpm fixtures:live`,
    );
  }
  const party = fixtures.parties.find((candidate) => candidate.planKey === 'pro');
  if (!party) {
    throw new Error(
      'No dedicated fixture tenant. Re-run fixtures:live with BMSCORE_FIXTURE_DEDICATED=true.',
    );
  }
  return party;
}

async function clusterIdentifierFor(organisationId: string): Promise<string> {
  // Read back through the same registry the platform uses rather than deriving the name,
  // so the drill notices if provisioning put the tenant somewhere unexpected.
  const { ControlPlane } = await import('@bmscore/control-plane');
  const tenant = await ControlPlane.fromEnv().tenantRegistry.get(organisationId);
  if (!tenant) throw new Error(`No registry row for ${organisationId}`);
  if (tenant.infra_mode !== 'dedicated') {
    throw new Error(`${organisationId} is on a shared cluster; this drill cannot run against it.`);
  }
  return tenant.cluster_identifier;
}

/**
 * Waits until Aurora can restore to a moment *after* `after`.
 *
 * A freshly created cluster has no restorable window: the first automated backup has not
 * happened, and `LatestRestorableTime` trails real time by several minutes even once it
 * has. Without this wait the drill would ask for a restore point Aurora rejects, which
 * looks like a broken script rather than a young cluster.
 */
async function waitForRestorableWindowPast(identifier: string, after: Date): Promise<Date> {
  const deadline = Date.now() + 30 * 60_000;
  for (;;) {
    const result = await rds.send(
      new DescribeDBClustersCommand({ DBClusterIdentifier: identifier }),
    );
    const cluster = result.DBClusters?.[0];
    const latest = cluster?.LatestRestorableTime;
    if (latest && latest.getTime() > after.getTime()) return latest;
    if (Date.now() > deadline) {
      throw new Error(
        `Cluster ${identifier} still had no restorable point after ${after.toISOString()} ` +
          `30 minutes later (latest: ${latest?.toISOString() ?? 'none'})`,
      );
    }
    logger.info('waiting for the restorable window to advance', {
      cluster_identifier: identifier,
      latest_restorable_time: latest?.toISOString() ?? null,
      needs_to_pass: after.toISOString(),
    });
    await new Promise((resolve) => setTimeout(resolve, 30_000));
  }
}

function runRestore(organisationId: string, restorePoint: Date): void {
  const args = ['tenant:restore', organisationId, 'restore', '--to', restorePoint.toISOString()];
  logger.info('running the operator command', { command: `pnpm ${args.join(' ')}` });
  const result = spawnSync('pnpm', args, {
    stdio: 'inherit',
    env: { ...process.env, BMSCORE_STAGE: stage },
  });
  if (result.status !== 0) throw new Error(`tenant:restore exited ${result.status}`);
}

async function main(): Promise<void> {
  if (!API_URL) throw new Error('Set BMSCORE_API_URL to the deployed distribution.');

  const party = dedicatedParty();
  const sourceCluster = await clusterIdentifierFor(party.organisationId);
  logger.info('drill subject', {
    organisation_id: party.organisationId,
    cluster_identifier: sourceCluster,
  });

  // --- a collection to lose and find again --------------------------------
  const collectionName = `Restore Drill ${new Date().toISOString().slice(11, 19)}`;
  const created = await call(party, `/api/organisations/${party.organisationId}/collections`, {
    method: 'POST',
    body: JSON.stringify({
      name: collectionName,
      fields: [{ name: 'Marker', type: 'text', required: true }],
    }),
  });
  if (created.status !== 201) {
    throw new Error(`Creating the drill collection failed: ${created.status}`);
  }
  // Field *keys*, not names: the API derives `marker` from a field named `Marker`, and
  // record writes are keyed by the key. Reading it back from the create response rather
  // than assuming the derivation keeps the drill honest about which one it is using.
  const collection = created.body.collection as {
    key: string;
    fields: { key: string; name: string }[];
  };
  const collectionKey = collection.key;
  const markerKey = collection.fields.find((field) => field.name === 'Marker')!.key;
  const recordsPath = `/api/organisations/${party.organisationId}/collections/${collectionKey}/records`;

  const before = await call(party, recordsPath, {
    method: 'POST',
    body: JSON.stringify({ [markerKey]: 'before-the-restore-point' }),
  });
  if (before.status !== 201) throw new Error(`Writing R1 failed: ${before.status}`);
  const r1WrittenAt = new Date();
  record(
    'R1 written before the restore point',
    true,
    `${collectionKey} · ${r1WrittenAt.toISOString()}`,
  );

  // --- pick a restore point that is provably after R1 ----------------------
  const restorePoint = await waitForRestorableWindowPast(sourceCluster, r1WrittenAt);
  record(
    'Restore point chosen from Aurora, not invented',
    true,
    `LatestRestorableTime ${restorePoint.toISOString()} (after R1)`,
  );

  const after = await call(party, recordsPath, {
    method: 'POST',
    body: JSON.stringify({ [markerKey]: 'after-the-restore-point' }),
  });
  if (after.status !== 201) throw new Error(`Writing R2 failed: ${after.status}`);
  record('R2 written after the restore point', true, new Date().toISOString());

  // --- the thing being proven ---------------------------------------------
  const startedAt = Date.now();
  runRestore(party.organisationId, restorePoint);
  const minutes = Math.round((Date.now() - startedAt) / 60_000);

  const restoredCluster = await clusterIdentifierFor(party.organisationId);
  record(
    'Tenant switched to a new cluster',
    restoredCluster !== sourceCluster,
    `${sourceCluster} → ${restoredCluster} in ${minutes} minutes`,
  );

  const query = await call(party, `${recordsPath}/query`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const markers = ((query.body.records as { fields: Record<string, unknown> }[] | undefined) ?? [])
    .map((row) => String(row.fields[markerKey] ?? ''))
    .sort();

  record(
    'The application reads the restored cluster',
    query.status === 200,
    `${query.status} · ${markers.length} record(s) — no redeployment, no credential change`,
  );
  record(
    'R1 survived the restore',
    markers.includes('before-the-restore-point'),
    markers.join(', ') || '(none)',
  );
  record(
    'R2 is gone — the restore landed on the requested moment',
    !markers.includes('after-the-restore-point'),
    `restore point ${restorePoint.toISOString()}`,
  );

  const failed = checks.filter((check) => !check.passed);
  console.log(
    `\n${checks.length - failed.length}/${checks.length} checks passed on stage "${stage}".`,
  );
  console.log(
    [
      '',
      'The superseded cluster is still running. Once you are satisfied:',
      `  pnpm tenant:restore ${party.organisationId} decommission --cluster ${sourceCluster}`,
      '',
    ].join('\n'),
  );
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  logger.error('restore drill failed', { error });
  process.exitCode = 1;
});
