/**
 * Takes the whole platform down so it stops costing money while development is paused.
 *
 * Order matters. Tenant Aurora clusters and buckets are created at runtime by the
 * provisioning workflow, so CloudFormation does not know about them — destroying the
 * stacks first would orphan them, still running and still billing. So: tenants first,
 * stacks second.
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

// 2. The CDK-managed stacks.
if (dryRun) {
  console.log('\n[dry-run] would run: cdk destroy --all');
} else {
  run('pnpm', ['exec', 'cdk', 'destroy', '--all', '--force', '-c', `stage=${stage}`], 'infra/cdk');
  console.log('\nPlatform is down. Run `pnpm infra:up` to bring it back.');
}
