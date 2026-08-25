/**
 * Takes the whole platform down so it stops costing money while development is paused.
 *
 * Order matters, and there are three steps rather than two.
 *
 * Tenant Aurora clusters and buckets are created at runtime by the provisioning
 * workflow, so CloudFormation does not know about them — destroying the stacks first
 * would orphan them, still running and still billing. So: tenants first.
 *
 * Shared clusters are next, and they were not here until Phase 6 first tore a stage
 * down for real. `plan.md` F3 keeps a shared cluster outside CDK so `cdk destroy` cannot
 * take every trial tenant's data with it — sound, and it had a consequence nobody had
 * hit: the cluster occupies the CDK-managed subnet group, so leaving it behind makes
 * `TenantProvisioning` fail to delete with
 *
 *     Cannot delete the subnet group 'bmscore-dev-tenant' because at least one
 *     database instance: bms-dev-shr-default-w1 is still using it.
 *
 * and the stage is left half-destroyed, still billing — the exact outcome this script
 * exists to prevent. The protection F3 wanted now lives in the guard inside
 * `teardown-shared-clusters.ts`: ephemeral stages only, unless explicitly forced.
 *
 * Stacks last.
 */
import { spawnSync } from 'node:child_process';

const stage = process.env.BMSCORE_STAGE ?? 'dev';
const region = process.env.AWS_REGION ?? 'af-south-1';
const dryRun = process.argv.includes('--dry-run');

function run(command: string, args: string[], cwd?: string): void {
  console.log(`\n$ ${command} ${args.join(' ')}\n`);
  const result = spawnSync(command, args, { stdio: 'inherit', cwd, shell: false });
  if (result.status !== 0) {
    console.error(`\nCommand failed with exit code ${result.status}`);
    process.exit(result.status ?? 1);
  }
}

console.log(`Tearing down bmscore stage="${stage}" in ${region}.`);
if (dryRun) console.log('DRY RUN — nothing will be deleted.\n');

// 1. Runtime-provisioned tenant resources (invisible to CloudFormation).
run('pnpm', ['exec', 'tsx', 'scripts/teardown-tenants.ts', ...(dryRun ? ['--dry-run'] : [])]);

// 2. Shared clusters. Deliberately destructive, and guarded: the script refuses on any
//    stage but `dev` without --force, because elsewhere this is customer data.
run('pnpm', [
  'exec',
  'tsx',
  'scripts/teardown-shared-clusters.ts',
  ...(dryRun ? ['--dry-run'] : []),
  ...(process.argv.includes('--force') ? ['--force'] : []),
]);

// 3. The CDK-managed stacks.
if (dryRun) {
  console.log('\n[dry-run] would run: cdk destroy --all');
} else {
  run('pnpm', ['exec', 'cdk', 'destroy', '--all', '--force', '-c', `stage=${stage}`], 'infra/cdk');
  console.log('\nPlatform is down. Run `pnpm infra:up` to bring it back.');
}
