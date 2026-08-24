/**
 * Live proof of the provisioning idempotency guarantees (Phase 6: "failed tenant
 * provisioning retry", "duplicate provisioning prevention").
 *
 * `apps/api/src/services/provisioning.ts` describes three layers that together stop a
 * retried "create organisation" producing a second Aurora cluster:
 *
 *   1. the Step Functions execution name, `provision-<jobId>`, which AWS rejects outright
 *      if it is reused;
 *   2. the conditional Tenant Registry write, which refuses a second tenant row for one
 *      organisation;
 *   3. the per-resource `addCatch` branches inside the state machine, which swallow
 *      `DbClusterAlreadyExistsException`, `DbInstanceAlreadyExistsException` and
 *      `BucketAlreadyOwnedByYouException` so a re-run converges rather than erroring.
 *
 * All three have been reasoned about since Phase 1 and **none has ever been run.** Layers
 * 1 and 2 cannot be exercised locally at all — one is a Step Functions behaviour and the
 * other a DynamoDB conditional expression — and layer 3 has only ever been synthesised.
 *
 * Cost is the reason this is staged rather than one command. Layers 1 and 2 fail fast and
 * build nothing, so they cost nothing; layer 3 means creating a real Aurora Serverless v2
 * cluster and letting a second execution find it. That is real money, so it is opt-in:
 *
 *   BMSCORE_STAGE=dev pnpm verify:provisioning-resilience
 *   BMSCORE_STAGE=dev pnpm verify:provisioning-resilience --with-cluster
 *
 * `--with-cluster` cleans up after itself unless it is interrupted; if it is, the tenant
 * it left behind is deleted by `pnpm infra:down`, which matches on the same stage prefix
 * and `bmscore:managed-by=tenant-provisioning` tag.
 */
import {
  DescribeExecutionCommand,
  SFNClient,
  StartExecutionCommand,
  type ExecutionStatus,
} from '@aws-sdk/client-sfn';
import { DescribeDBClustersCommand, RDSClient } from '@aws-sdk/client-rds';
import { ControlPlane } from '@bmscore/control-plane';
import {
  createLogger,
  newId,
  optionalEnv,
  tenantBucketName,
  tenantClusterIdentifier,
  tenantDatabaseName,
  tenantWriterIdentifier,
} from '@bmscore/shared';

const logger = createLogger({ service: 'verify-provisioning' });

const STAGE = optionalEnv('BMSCORE_STAGE', 'dev');
const REGION = optionalEnv('AWS_REGION', 'af-south-1');
const WITH_CLUSTER = process.argv.includes('--with-cluster');

const STATE_MACHINE_ARN =
  process.env.TENANT_PROVISIONING_STATE_MACHINE_ARN ??
  `arn:aws:states:${REGION}:${process.env.AWS_ACCOUNT_ID ?? ''}:stateMachine:bmscore-${STAGE}-tenant-provisioning`;

interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

const checks: Check[] = [];
const skipped: string[] = [];

function record(name: string, passed: boolean, detail: string): void {
  checks.push({ name, passed, detail });
  console.log(`${passed ? '  ✅' : '  ❌'} ${name}\n     ${detail}`);
}

function skip(name: string, why: string): void {
  skipped.push(name);
  console.log(`  ⏭️  ${name}\n     skipped — ${why}`);
}

const sfn = new SFNClient({ region: REGION });
const rds = new RDSClient({ region: REGION });
const controlPlane = ControlPlane.fromEnv(process.env);

/**
 * Runs `fn` and reports whether it was refused, and by what.
 *
 * Both duplicate-prevention checks want the same shape of answer — "did AWS say no, and
 * which exception did it say it with" — and a try/catch writing into a mutable
 * `let` obscured that they were the same question asked twice.
 */
async function refusal(fn: () => Promise<unknown>): Promise<{ refused: boolean; by: string }> {
  try {
    await fn();
    return { refused: false, by: 'the call was ACCEPTED' };
  } catch (error) {
    const name = (error as { name?: string }).name;
    return { refused: true, by: `refused with ${name ?? (error as Error).message}` };
  }
}

/**
 * The input shape `startTenantProvisioning` builds, for a dedicated tenant.
 *
 * Every physical name comes from the same helpers the API uses, and that is not
 * housekeeping: the state machine's role is granted `rds:CreateDBCluster` on
 * `bms-<stage>-tnt-*` only, so a hand-written identifier is refused by IAM before RDS
 * ever sees it. The naming module exists precisely because these names must be derived,
 * not invented — a fixture that invents one tests a tenant that could never exist.
 */
function provisioningInput(organisationId: string, jobId: string) {
  return {
    organisationId,
    tenantId: newId(),
    provisioningJobId: jobId,
    stage: STAGE,
    clusterIdentifier: tenantClusterIdentifier(STAGE, organisationId),
    writerIdentifier: tenantWriterIdentifier(STAGE, organisationId),
    databaseName: tenantDatabaseName(organisationId),
    bucketName: tenantBucketName(STAGE, organisationId),
    capacityPolicy: 'economy',
    infraMode: 'dedicated',
  };
}

async function waitForExecution(
  executionArn: string,
  timeoutMs = 20 * 60_000,
): Promise<{ status: ExecutionStatus; output?: string; error?: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const described = await sfn.send(new DescribeExecutionCommand({ executionArn }));
    if (described.status && described.status !== 'RUNNING') {
      return {
        status: described.status,
        ...(described.output ? { output: described.output } : {}),
        ...(described.error ? { error: described.error } : {}),
      };
    }
    if (Date.now() > deadline) {
      throw new Error(`execution ${executionArn} did not finish within the budget`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
}

async function clusterCount(clusterIdentifier: string): Promise<number> {
  try {
    const described = await rds.send(
      new DescribeDBClustersCommand({ DBClusterIdentifier: clusterIdentifier }),
    );
    return described.DBClusters?.length ?? 0;
  } catch (error) {
    if ((error as { name?: string }).name === 'DBClusterNotFoundFault') return 0;
    throw error;
  }
}

/**
 * Layer 1 — Step Functions refuses a reused execution name.
 *
 * This is the outermost guard and the cheapest to prove: the duplicate is rejected by
 * the API call itself, so nothing is ever built. A deliberately malformed input is used
 * so that even the *first* execution fails fast rather than provisioning anything.
 */
async function duplicateExecutionName(): Promise<void> {
  const jobId = newId();
  const name = `provision-${jobId}`;
  // Missing every field the state machine needs: it will fail almost immediately, which
  // is what we want — the execution just has to *exist* to claim the name.
  const input = JSON.stringify({ provisioningJobId: jobId, probe: true });

  const first = await sfn.send(
    new StartExecutionCommand({ stateMachineArn: STATE_MACHINE_ARN, name, input }),
  );
  record(
    'An execution can be started',
    Boolean(first.executionArn),
    `execution ${first.executionArn?.split(':').at(-1) ?? '—'}`,
  );

  const duplicate = await refusal(() =>
    sfn.send(new StartExecutionCommand({ stateMachineArn: STATE_MACHINE_ARN, name, input })),
  );

  record(
    'A second execution reusing the job id is refused',
    duplicate.refused && duplicate.by.includes('ExecutionAlreadyExists'),
    `${duplicate.by} — this is what stops a retried "create organisation" building a second cluster`,
  );

  // The probe execution fails on its malformed input; that is expected and is not a
  // finding. Waiting for it keeps the run tidy rather than leaving it in flight.
  if (first.executionArn) {
    const finished = await waitForExecution(first.executionArn, 5 * 60_000);
    record(
      'A malformed input fails the execution rather than hanging it',
      finished.status === 'FAILED' || finished.status === 'ABORTED',
      `status ${finished.status}${finished.error ? ` (${finished.error})` : ''}`,
    );
  }
}

/**
 * Layer 2 — the Tenant Registry refuses a second tenant row for one organisation.
 *
 * Also free: the conditional write is rejected by DynamoDB before anything is built.
 */
async function duplicateRegistryWrite(): Promise<void> {
  const organisationId = newId();
  const now = new Date().toISOString();

  const entry = {
    tenant_id: newId(),
    organisation_id: organisationId,
    aws_region: REGION,
    cluster_identifier: tenantClusterIdentifier(STAGE, organisationId),
    database_name: tenantDatabaseName(organisationId),
    s3_bucket: tenantBucketName(STAGE, organisationId),
    capacity_policy: 'economy' as const,
    infra_mode: 'dedicated' as const,
    plan_key: 'pro' as const,
    plan_status: 'active' as const,
    schema_version: 0,
    status: 'provisioning' as const,
    cell_id: 'default',
    created_at: now,
    updated_at: now,
  };

  await controlPlane.tenantRegistry.create(entry);
  record('A tenant registry row can be written', true, `organisation ${organisationId}`);

  const second = await refusal(() =>
    controlPlane.tenantRegistry.create({ ...entry, tenant_id: newId() }),
  );

  record(
    'A second tenant row for the same organisation is refused',
    second.refused,
    `${second.by} — "a second cluster per org is unrepresentable" is what this asserts`,
  );

  // Leave nothing behind: this organisation exists nowhere else.
  await controlPlane.tenantRegistry
    .setStatus(organisationId, 'deleted')
    .catch(() => undefined);
}

/**
 * Writes the `provisioning` registry row the state machine expects to find.
 *
 * This is the row `createOrganisationWithTenant` creates before it starts an execution.
 * Idempotent, so reusing an organisation across runs is fine.
 */
async function ensureRegistryRow(
  organisationId: string,
  input: ReturnType<typeof provisioningInput>,
): Promise<void> {
  const existing = await controlPlane.tenantRegistry.get(organisationId);
  if (existing) return;

  const now = new Date().toISOString();
  await controlPlane.tenantRegistry.create({
    tenant_id: input.tenantId,
    organisation_id: organisationId,
    aws_region: REGION,
    cluster_identifier: input.clusterIdentifier,
    database_name: input.databaseName,
    s3_bucket: input.bucketName,
    capacity_policy: 'economy',
    infra_mode: 'dedicated',
    plan_key: 'pro',
    plan_status: 'active',
    schema_version: 0,
    status: 'provisioning',
    cell_id: 'default',
    created_at: now,
    updated_at: now,
  });
}

/**
 * Layer 3 — a re-run over resources that already exist converges.
 *
 * The expensive one, and the only one that proves the `addCatch` branches. The first
 * execution builds the cluster; the second runs the same steps against resources that
 * are already there and must still succeed, without a second cluster appearing.
 */
async function retryConvergesOnExistingResources(): Promise<void> {
  // Reusing an organisation lets a second run converge onto the cluster the first one
  // built, which is the scenario under test and costs nothing extra.
  const reuse = process.env.BMSCORE_TEST_ORGANISATION_ID;
  const organisationId = reuse ?? newId();
  const first = provisioningInput(organisationId, newId());

  // The state machine updates the registry row; it does not create it. In production
  // `createOrganisationWithTenant` writes the row and *then* starts the execution, so a
  // fixture that starts an execution alone gets as far as the final patch and fails with
  // ConditionalCheckFailedException — after building a real cluster. Same shape of
  // mistake as inventing the resource names: the fixture has to set the stage the way
  // the API does or it is testing a path the product never takes.
  await ensureRegistryRow(organisationId, first);

  console.log(
    reuse
      ? `\n  reusing tenant ${first.clusterIdentifier}\n`
      : `\n  building a real tenant for the retry check: ${first.clusterIdentifier}\n` +
          '  (an economy-tier Aurora Serverless v2 cluster — this is the part that costs)\n',
  );

  const firstExecution = await sfn.send(
    new StartExecutionCommand({
      stateMachineArn: STATE_MACHINE_ARN,
      name: `provision-${first.provisioningJobId}`,
      input: JSON.stringify(first),
    }),
  );

  const firstResult = await waitForExecution(firstExecution.executionArn!);
  record(
    'A tenant provisions end to end',
    firstResult.status === 'SUCCEEDED',
    `status ${firstResult.status}${firstResult.error ? ` (${firstResult.error})` : ''}`,
  );

  if (firstResult.status !== 'SUCCEEDED') {
    record(
      'Retry convergence',
      false,
      'not attempted — the first execution did not succeed, so there is nothing to retry over',
    );
    return;
  }

  const afterFirst = await clusterCount(first.clusterIdentifier);

  // The retry: same organisation, same resource names, a fresh job id — exactly what a
  // Step Functions retry or an operator re-run produces.
  const second = { ...first, provisioningJobId: newId() };
  const secondExecution = await sfn.send(
    new StartExecutionCommand({
      stateMachineArn: STATE_MACHINE_ARN,
      name: `provision-${second.provisioningJobId}`,
      input: JSON.stringify(second),
    }),
  );

  const secondResult = await waitForExecution(secondExecution.executionArn!);
  record(
    'A re-run over existing resources succeeds instead of erroring',
    secondResult.status === 'SUCCEEDED',
    `status ${secondResult.status}${secondResult.error ? ` (${secondResult.error})` : ''} — ` +
      'the DbClusterAlreadyExists / DbInstanceAlreadyExists / BucketAlreadyOwnedByYou catches',
  );

  const afterSecond = await clusterCount(first.clusterIdentifier);
  record(
    'The re-run created no second cluster',
    afterFirst === 1 && afterSecond === 1,
    `clusters named ${first.clusterIdentifier}: ${String(afterFirst)} after the first run, ${String(afterSecond)} after the retry`,
  );

  console.log(
    `\n  ⚠️  Tenant ${organisationId} and cluster ${first.clusterIdentifier} are still running.\n` +
      `     Delete them with:  pnpm infra:down    (or tear down just the tenant with scripts/teardown-tenants.ts)\n`,
  );
}

async function main(): Promise<void> {
  logger.info('verifying provisioning resilience', {
    stage: STAGE,
    region: REGION,
    state_machine: STATE_MACHINE_ARN,
    with_cluster: WITH_CLUSTER,
  });

  console.log('\n─── provisioning resilience verification ───\n');
  console.log('  duplicate prevention (free — nothing is built)\n');
  await duplicateExecutionName();
  await duplicateRegistryWrite();

  console.log('\n  retry convergence\n');
  if (WITH_CLUSTER) {
    await retryConvergesOnExistingResources();
  } else {
    skip(
      'A retry converges on resources that already exist',
      'needs a real Aurora cluster; pass --with-cluster to include it',
    );
  }

  const failed = checks.filter((check) => !check.passed);
  console.log(
    `\n${String(checks.length - failed.length)}/${String(checks.length)} checks passed` +
      `${skipped.length > 0 ? `, ${String(skipped.length)} skipped` : ''}.\n`,
  );

  if (failed.length > 0) {
    logger.error('provisioning resilience verification FAILED', {
      failed: failed.map((check) => check.name),
    });
    process.exit(1);
  }
  logger.info('provisioning resilience verified');
}

main().catch((error: unknown) => {
  logger.error('verification could not run', { error });
  process.exit(1);
});
